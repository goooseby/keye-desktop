use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::{BTreeMap, HashSet}, fs, io::{self, Write}, path::{Path, PathBuf}, sync::{mpsc, Mutex}, time::{Duration, Instant}};

static EXPORT_LOCK: Mutex<()> = Mutex::new(());

const NO_SPEECH: &str = "这节课暂无语音识别文字。";

pub fn fetch(window: &tauri::WebviewWindow, lesson: &str, seconds: u64) -> Result<Option<String>, String> {
    let seconds = seconds.clamp(5, 600);
    let args = json!([format!("__keyeSpeech{}", uuid::Uuid::new_v4().simple()), lesson, seconds * 1000]);
    let key = args[0].to_string();
    let script = include_str!("transcript_request.js").replace("/*ARGS*/", &args.to_string());
    window.eval(script).map_err(|_| "无法访问学校登录会话。")?;
    let result = (|| {
        let deadline = Instant::now() + Duration::from_secs(seconds + 2);
        while Instant::now() < deadline {
            let (send, receive) = mpsc::channel();
            window.eval_with_callback(format!("window[{key}] ?? null"), move |value| {
                let _ = send.send(value);
            }).map_err(|_| "无法读取学校平台响应。")?;
            let data = receive.recv_timeout(Duration::from_secs(2)).map_err(|_| "学校网页暂时无响应。")?;
            let response: Value = serde_json::from_str(&data).map_err(|_| "平台响应格式有误。")?;
            if let Some(error) = response["error"].as_str() {
                return Err(error.to_owned());
            }
            if let Some(payload) = response.get("data") {
                return decode(payload);
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        Err("获取超时，请重试。".into())
    })();
    let _ = window.eval(format!("delete window[{key}]"));
    result
}

fn decode(payload: &Value) -> Result<Option<String>, String> {
    if payload["code"] == 10002 && payload["msg"] == "未查询到语音数据" {
        return Ok(None);
    }
    match crate::platform::parse_transcript(payload) {
        Ok(result) => Ok(Some(result.lines.join("\n"))),
        Err(error) if error == NO_SPEECH => Ok(None),
        Err(error) => Err(error),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Lesson {
    course_id: String,
    course: String,
    day: String,
    number: String,
    text: String,
}

#[derive(Clone, Copy)]
enum ExportMode { Single, Course, Lesson }

fn filename(name: &str) -> String {
    let clean: String = name.trim().chars().take(72).map(|ch| {
        if ch.is_control() || "\\/:*?\"<>|".contains(ch) { '_' } else { ch }
    }).collect();
    clean.trim_end_matches([' ', '.']).to_owned()
}

fn markdown_body(text: &str) -> String {
    let mut body = String::new();
    let mut length = 0;
    for line in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
        if length >= 480 {
            body.push('\n');
            length = 0;
        }
        if line.starts_with(['#', '-', '+', '*', '`', '~']) {
            body.push('\\');
        }
        body.push_str(&line.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;"));
        body.push('\n');
        length += line.chars().count();
    }
    body
}

fn documents(lessons: Vec<Lesson>, mode: ExportMode) -> Result<Vec<(PathBuf, String)>, String> {
    let mut courses = BTreeMap::<String, Vec<Lesson>>::new();
    let mut seen = HashSet::new();
    for lesson in lessons {
        if lesson.number.is_empty() || !lesson.number.bytes().all(|ch| ch.is_ascii_digit())
            || chrono::NaiveDate::parse_from_str(&lesson.day, "%Y-%m-%d").is_err()
            || lesson.text.trim().is_empty() || !seen.insert((lesson.course_id.clone(), lesson.number.clone())) {
            return Err("课次数据无效或重复。".into());
        }
        courses.entry(lesson.course_id.clone()).or_default().push(lesson);
    }
    let mut files = Vec::new();
    let mut names = HashSet::new();
    let mut single = String::from("# 课堂转写\n");
    for mut lessons in courses.into_values() {
        lessons.sort_by(|a, b| (&a.day, a.number.len(), &a.number).cmp(&(&b.day, b.number.len(), &b.number)));
        let course = filename(&lessons[0].course);
        let course = if course.is_empty() { "未命名课程".into() } else { course };
        let mut name = format!("{course} - 课堂转写");
        let mut index = 2;
        while !names.insert(name.to_lowercase()) {
            name = format!("{course} - 课堂转写 ({index})");
            index += 1;
        }
        let mut combined = match mode {
            ExportMode::Single => format!("\n## {course}\n"),
            _ => format!("# {course} · 课堂转写\n"),
        };
        for lesson in lessons {
            let heading = if matches!(mode, ExportMode::Single) { "###" } else { "##" };
            let section = format!("{heading} {} · 课次 {}\n\n{}", lesson.day, lesson.number, markdown_body(&lesson.text));
            if matches!(mode, ExportMode::Lesson) {
                let path = PathBuf::from(&name).join(format!("{} - 课次 {}.md", lesson.day, lesson.number));
                files.push((path, section));
            } else {
                combined.push_str("\n---\n\n");
                combined.push_str(&section);
            }
        }
        match mode {
            ExportMode::Single => single.push_str(&combined),
            ExportMode::Course => files.push((PathBuf::from(format!("{name}.md")), combined)),
            ExportMode::Lesson => {}
        }
    }
    if matches!(mode, ExportMode::Single) && !names.is_empty() {
        files.push((PathBuf::from("课堂转写.md"), single));
    }
    if files.is_empty() { return Err("没有可导出的转写。".into()); }
    Ok(files)
}

pub fn export(data: &Value) -> Result<Value, String> {
    let mode = match data["mode"].as_str() {
        Some("single") => ExportMode::Single,
        Some("course") => ExportMode::Course,
        Some("lesson") => ExportMode::Lesson,
        _ => return Err("请选择导出方式。".into()),
    };
    let lessons = serde_json::from_value(data["lessons"].clone()).map_err(|_| "导出数据无效。")?;
    let files = documents(lessons, mode)?;
    let Some(root) = rfd::FileDialog::new().set_title("选择转写导出目录").pick_folder() else {
        return Ok(json!(false));
    };
    let _guard = EXPORT_LOCK.lock().map_err(|_| "导出暂不可用，请重试。")?;
    let (path, written) = write_documents(&root, &files).map_err(|e| format!("无法保存转写：{e}"))?;
    Ok(json!({"path": path, "files": written, "skipped": files.len() - written}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lessons() -> Vec<Lesson> {
        [("a", "B", "2026-12-10", "12"), ("a", "B", "2026-12-02", "10"),
         ("b", "b", "2026-12-09", "7")].into_iter().map(|(id, course, day, number)| Lesson {
            course_id: id.into(), course: course.into(), day: day.into(), number: number.into(),
            text: "# 原文 <例>".into(),
        }).collect()
    }

    #[test]
    fn export_modes_keep_order_and_disambiguate_same_named_courses() {
        let single = documents(lessons(), ExportMode::Single).unwrap();
        assert_eq!(single.len(), 1);
        assert!(single[0].1.contains("### 2026-12-02 · 课次 10"));
        let courses = documents(lessons(), ExportMode::Course).unwrap();
        assert_eq!(courses.len(), 2);
        assert_ne!(courses[0].0, courses[1].0);
        assert!(courses[0].1.find("2026-12-02").unwrap() < courses[0].1.find("2026-12-10").unwrap());
        let split = documents(lessons(), ExportMode::Lesson).unwrap();
        assert_eq!(split.len(), 3);
        assert!(split[0].1.contains("\\# 原文 &lt;例&gt;"));
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.build/test-data")
            .join(uuid::Uuid::new_v4().simple().to_string());
        fs::create_dir_all(&root).unwrap();
        let first = write_documents(&root, &split).unwrap();
        let second = write_documents(&root, &split).unwrap();
        assert_eq!(first.0, second.0);
        assert_eq!((first.1, second.1), (3, 0));
        assert_eq!(fs::read_to_string(first.0.join(&split[0].0)).unwrap(), split[0].1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_the_observed_no_speech_response_counts_as_empty() {
        assert_eq!(decode(&json!({"code":10002,"msg":"未查询到语音数据"})).unwrap(), None);
        assert!(decode(&json!({"code":10002,"msg":"其他错误"})).is_err());
    }

    #[test]
    fn reuses_existing_course_folder_and_preserves_edited_files() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.build/test-data")
            .join(uuid::Uuid::new_v4().simple().to_string()).join("课堂转写");
        let course = root.join("机器学习");
        fs::create_dir_all(&course).unwrap();
        let name = "2026-12-10 - 课次 12.md";
        let original = course.join(name);
        let copy = course.join("2026-12-10 - 课次 12 (2).md");
        let body = "原文\n";
        let files = [(PathBuf::from("机器学习 - 课堂转写").join(name), body.to_owned())];
        fs::write(&original, "\u{feff}原文\r\n").unwrap();
        assert_eq!(write_documents(&root, &files).unwrap(), (root.clone(), 0));
        fs::write(&original, "用户修改").unwrap();
        assert_eq!(write_documents(root.parent().unwrap(), &files).unwrap(), (root.clone(), 1));
        assert_eq!(fs::read_to_string(&original).unwrap(), "用户修改");
        assert_eq!(fs::read_to_string(&copy).unwrap(), body);
        fs::rename(copy, course.join("2026-12-10 - 课次 12 (4).md")).unwrap();
        assert_eq!(write_documents(&root, &files).unwrap(), (root.clone(), 0));
        assert!(!root.join("课堂转写").exists());
        fs::remove_dir_all(root.parent().unwrap()).unwrap();
    }
}

fn same_document(path: &Path, body: &str) -> io::Result<bool> {
    if !path.is_file() {
        return Ok(false);
    }
    let bytes = fs::read(path)?;
    Ok(bytes == body.as_bytes() || std::str::from_utf8(&bytes).is_ok_and(|text| {
        text.trim_start_matches('\u{feff}').replace("\r\n", "\n") == body
    }))
}

fn write_document(path: &Path, body: &str) -> io::Result<bool> {
    let parent = path.parent().unwrap();
    let stem = path.file_stem().unwrap().to_string_lossy();
    if same_document(path, body)? {
        return Ok(false);
    }
    for entry in fs::read_dir(parent)? {
        let entry = entry?;
        let name = entry.file_name();
        let numbered = name.to_str().and_then(|name| {
            let (base, suffix) = name.rsplit_once(" (")?;
            let same_stem = base == stem || cfg!(windows) && base.eq_ignore_ascii_case(&stem);
            if !same_stem { return None; }
            suffix.strip_suffix(").md")?.parse::<usize>().ok()
        });
        if numbered.is_some_and(|number| number >= 2) && same_document(&entry.path(), body)? {
            return Ok(false);
        }
    }
    for index in 1.. {
        let target = if index == 1 { path.to_path_buf() } else {
            parent.join(format!("{stem} ({index}).md"))
        };
        match fs::OpenOptions::new().write(true).create_new(true).open(&target) {
            Ok(mut file) => {
                if let Err(error) = file.write_all(body.as_bytes()).and_then(|_| file.sync_all()) {
                    drop(file);
                    let _ = fs::remove_file(&target);
                    return Err(error);
                }
                return Ok(true);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                if same_document(&target, body)? { return Ok(false); }
            }
            Err(error) => return Err(error),
        }
    }
    unreachable!()
}

fn write_documents(root: &Path, files: &[(PathBuf, String)]) -> io::Result<(PathBuf, usize)> {
    let target = if root.file_name().is_some_and(|name| name == "课堂转写") {
        root.to_path_buf()
    } else {
        root.join("课堂转写")
    };
    fs::create_dir_all(&target)?;
    let mut written = 0;
    for (relative, body) in files {
        let parent = relative.parent().unwrap();
        let course = parent.to_str().and_then(|name| name.strip_suffix(" - 课堂转写"));
        let directory = match course {
            Some(course) if !target.join(parent).exists() && target.join(course).is_dir() => target.join(course),
            _ => target.join(parent),
        };
        let path = directory.join(relative.file_name().unwrap());
        fs::create_dir_all(path.parent().unwrap())?;
        written += usize::from(write_document(&path, body)?);
    }
    Ok((target, written))
}
