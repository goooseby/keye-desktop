use chrono::{Duration, NaiveDate};
use percent_encoding::percent_decode_str;
use regex::Regex;
use reqwest::blocking::Client;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs, io::Write, path::{Path,PathBuf}, sync::Mutex, time::{Duration as StdDuration,Instant}};

#[derive(Clone)]
pub struct Auth { pub cookie: String, pub jwt: String, pub user: String, pub tenant: String }

pub fn parse_cookies(cookies:&[tauri::webview::cookie::Cookie<'static>])->Option<Auth>{
    let mut values=std::collections::HashMap::new();
    for c in cookies {values.insert(c.name().to_string(),c.value().to_string());}
    let user_raw=percent_decode_str(values.get("JWTUser")?).decode_utf8().ok()?;
    let user:Value=serde_json::from_str(&user_raw).ok()?;
    let jwt_raw=percent_decode_str(values.get("_token")?).decode_utf8().ok()?;
    let jwt=Regex::new(r"eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+").ok()?.find(&jwt_raw)?.as_str().to_string();
    let user=user["id"].as_str().map(str::to_owned).or_else(||user["id"].as_i64().map(|n|n.to_string()))?;
    let tenant=user_value(&serde_json::from_str::<Value>(&user_raw).ok()?,"tenant_id")?;
    let cookie=values.iter().map(|(k,v)|format!("{k}={v}")).collect::<Vec<_>>().join("; ");
    Some(Auth{cookie,jwt,user,tenant})
}
fn user_value(v:&Value,key:&str)->Option<String>{v[key].as_str().map(str::to_owned).or_else(||v[key].as_i64().map(|n|n.to_string()))}

pub fn identity(prefix:&str,parts:&[&str])->String{
    let raw=serde_json::to_string(parts).unwrap_or_default();
    let hash=Sha256::digest(raw.as_bytes());
    format!("{prefix}:{}",hash.iter().map(|b|format!("{b:02x}")).collect::<String>())
}

pub fn client(auth:&Auth,timeout:u64)->Result<Client,String>{
    let mut headers=reqwest::header::HeaderMap::new();
    for (key,value) in [
        ("User-Agent","Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36".to_string()),
        ("Referer","https://video.jw.scut.edu.cn/".to_string()),
        ("Origin","https://video.jw.scut.edu.cn".to_string()),
        ("X-Requested-With","XMLHttpRequest".to_string()),
        ("Authorization",format!("Bearer {}",auth.jwt)),
        ("Cookie",auth.cookie.clone())]
    {headers.insert(reqwest::header::HeaderName::from_bytes(key.as_bytes()).map_err(|e|e.to_string())?,value.parse().map_err(|e:reqwest::header::InvalidHeaderValue|e.to_string())?);}
    Client::builder().no_proxy().timeout(StdDuration::from_secs(timeout.clamp(5,600))).default_headers(headers).build().map_err(|e|e.to_string())
}

fn get_json(client:&Client,url:&str,params:&[(&str,&str)])->Result<Value,String>{
    let send = || client.get(url).query(params).send();
    let first = send();
    let transient = match &first {
        Err(e) => e.is_timeout() || e.is_connect(),
        Ok(r) => matches!(r.status().as_u16(), 502..=504),
    };
    let response = if transient {
        drop(first);
        std::thread::sleep(StdDuration::from_millis(350));
        send()
    } else {
        first
    }.map_err(|_| "平台连接失败，请检查网络后重试。")?;
    if !response.status().is_success(){return Err(format!("平台请求失败（HTTP {}）。请检查登录状态和网络。",response.status()));}
    let media_type = response.headers().get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok()).unwrap_or_default()
        .split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    if !matches!(media_type.as_str(), "application/json" | "text/json") && !media_type.ends_with("+json") {
        return Err("平台未返回 JSON 数据，请检查登录状态。".into());
    }
    // reqwest errors can include the query string, including the school token.
    response.json().map_err(|_| "平台返回的数据无法解析，请稍后重试。".into())
}

fn schedule_blocks(response: &Value) -> Result<&[Value], String> {
    let code_ok = matches!(user_value(response, "code").as_deref(), Some("0" | "200"));
    if (response.get("code").is_some() && !code_ok) || response["success"] == false {
        return Err("平台未能返回课表，请检查登录状态后重试。".into());
    }
    // The schedule API reports an empty range as an application error inside HTTP 200.
    let result = &response["result"];
    let inner_code = user_value(result, "code");
    if inner_code.as_deref() == Some("400") && result["msg"].as_str().map(str::trim) == Some("课表为空")
        && (result["list"].is_null() || result["list"].as_array().is_some_and(Vec::is_empty))
    {
        return Ok(&[]);
    }
    if matches!(inner_code.as_deref(), Some("401" | "403")) {
        return Err("课表访问被拒绝，请检查登录状态。".into());
    }
    if result["success"] == false || (result.get("code").is_some()
        && !matches!(inner_code.as_deref(), Some("0" | "200"))) {
        return Err("学校平台未能查询课表，请稍后重试。".into());
    }
    let success = code_ok || response["success"] == true;
    match response.get("result") {
        Some(Value::Object(fields)) => match fields.get("list") {
            Some(Value::Array(list)) => return Ok(list),
            Some(Value::Null) => return Ok(&[]),
            None if fields.is_empty() && success => return Ok(&[]),
            _ => {}
        },
        Some(Value::Array(items)) if items.is_empty() => return Ok(&[]),
        Some(Value::Null) if success => return Ok(&[]),
        _ => {}
    }
    Err("课表数据不完整，请稍后重新扫描。".into())
}

pub fn scan(auth:&Auth,start:&str,end:&str,timeout:u64)->Result<Vec<Value>,String>{
    let client=client(auth,timeout)?;
    scan_weeks(auth, start, end, |a, b| {
        get_json(&client,"https://video.jw.scut.edu.cn/courseapi/v2/schedule/get-week-schedules",&[
            ("user_id",&auth.user),("tenant_id",&auth.tenant),("start_at",a),("end_at",b),("token",&auth.jwt)])
    })
}

fn scan_weeks(
    auth: &Auth, start: &str, end: &str,
    mut fetch: impl FnMut(&str, &str) -> Result<Value, String>,
) -> Result<Vec<Value>, String> {
    let mut day=NaiveDate::parse_from_str(start,"%Y-%m-%d").map_err(|_|"开始日期无效。")?;
    let final_day=NaiveDate::parse_from_str(end,"%Y-%m-%d").map_err(|_|"结束日期无效。")?;
    if final_day<day{return Err("开始日期不能晚于结束日期。".into());}
    if (final_day-day).num_days()>120{return Err("起止日期最多相差 120 天。".into());}
    let mut out=Vec::new();let mut seen=HashSet::new();
    while day<=final_day{
        let last=day+Duration::days((final_day-day).num_days().min(6));
        let a=day.format("%Y-%m-%d").to_string();let b=last.format("%Y-%m-%d").to_string();
        let context = |err: String| format!("{a} 至 {b}：{err}");
        let result=fetch(&a, &b).map_err(context)?;
        for block in schedule_blocks(&result).map_err(context)? {
            let invalid = || context("课次数据不完整，请重新扫描。".into());
            let date = block["day"].as_str().ok_or_else(invalid)?;
            let parsed = NaiveDate::parse_from_str(date, "%Y-%m-%d").map_err(|_| invalid())?;
            if !(day..=last).contains(&parsed) { continue; }
            let date = parsed.to_string();
            let courses = match block.get("course") {
                Some(Value::Array(rows)) => rows,
                Some(Value::Null) => continue,
                _ => return Err(invalid()),
            };
            for c in courses {
                let sub = user_value(c,"id").filter(|s| !s.trim().is_empty()).ok_or_else(invalid)?;
                let course_id = user_value(c,"course_id").filter(|s| !s.trim().is_empty()).ok_or_else(invalid)?;
                if !seen.insert((course_id.clone(), sub.clone())) { continue; }
                let title=c["course_title"].as_str().unwrap_or("未命名课程");
                let cid=identity("scut",&[&auth.tenant,&auth.user,&course_id,&sub]);
                let gid=identity("course",&[&auth.tenant,&auth.user,&course_id]);
                out.push(json!({"id":cid,"groupId":gid,"title":title,"course_id":course_id,"sub_id":sub,"day":date,"topic":"课堂课件"}));
            }
        }
        if last == final_day { break; }
        day=last+Duration::days(1);
    }
    out.sort_by(|a,b|a["day"].as_str().unwrap_or("").cmp(b["day"].as_str().unwrap_or("")));
    Ok(out)
}

pub fn image_urls(client:&Client,course:&Value)->Result<Vec<String>,String>{
    let result=get_json(client,"https://video.jw.scut.edu.cn/pptnote/v1/schedule/search-ppt",&[
        ("course_id",course["course_id"].as_str().unwrap_or("")),("sub_id",course["sub_id"].as_str().unwrap_or("")),("page","1"),("per_page","1000")])?;
    let items=result["list"].as_array().ok_or("没有收到有效课件列表。")?;
    let mut urls=Vec::new();let mut seen=HashSet::new();
    for item in items {let Some(raw)=item["content"].as_str() else{continue};let Ok(obj)=serde_json::from_str::<Value>(raw) else{continue};
        let Some(url)=obj["pptimgurl"].as_str().or_else(||obj["pptthumb"].as_str()) else{continue};
        if url.starts_with("https://")&&seen.insert(url.to_string()){urls.push(url.to_string());}
    }
    if urls.is_empty(){return Err("这节课没有可用的课件页面。".into());}
    Ok(urls)
}

pub struct Transcript {
    pub lines: Vec<String>,
}

pub(crate) fn parse_transcript(result: &Value) -> Result<Transcript, String> {
    if result["code"].as_i64() != Some(0) {
        return Err("平台未能返回语音识别结果，请检查登录状态后重试。".into());
    }
    let records = result["list"].as_array().ok_or("平台返回的语音识别列表格式有误。")?;
    let Some(record) = records.first() else { return Err("这节课暂无语音识别文字。".into()); };
    let field = if record["trans_type"] == "ai" { "zhtext" } else { "Text" };
    let segments = match &record["all_content"] {
        Value::Null => &[][..],
        Value::Array(segments) => segments.as_slice(),
        _ => return Err("平台返回的语音识别片段格式有误。".into()),
    };
    let lines: Vec<_> = segments.iter().filter_map(|segment| segment[field].as_str())
        .map(str::trim).filter(|line| !line.is_empty()).map(str::to_owned).collect();
    if lines.is_empty() {
        return Err("这节课暂无语音识别文字。".into());
    }
    Ok(Transcript { lines })
}

// Only structured diagnostics: never serialize Auth, response bodies or complete URLs.
static DOWNLOAD_LOG_LOCK:Mutex<()>=Mutex::new(());
struct DownloadLog { path:PathBuf, task:String }
impl DownloadLog {
    fn record(&self,event:&str,mut details:Value){
        // Release builds keep only failures; full request tracing belongs to development.
        if !cfg!(debug_assertions)&&!matches!(event,"page_skipped"|"download_failed")&&!(event=="page_result"&&details["ok"]==false){return;}
        details["event"]=json!(event);details["at"]=json!(chrono::Utc::now().to_rfc3339());details["task"]=json!(self.task);
        let write=(||->std::io::Result<()>{
            let _guard=DOWNLOAD_LOG_LOCK.lock().map_err(|_|std::io::Error::other("diagnostic lock unavailable"))?;
            if let Some(parent)=self.path.parent(){fs::create_dir_all(parent)?;}
            if fs::metadata(&self.path).is_ok_and(|m|m.len()>4*1024*1024){
                let backup=self.path.with_extension("previous.jsonl");
                match fs::remove_file(&backup){Ok(())=>{},Err(e) if e.kind()==std::io::ErrorKind::NotFound=>{},Err(e)=>return Err(e)}
                fs::rename(&self.path,backup)?;
            }
            let mut file=fs::OpenOptions::new().create(true).append(true).open(&self.path)?;
            writeln!(file,"{details}")
        })();
        if let Err(error)=write{eprintln!("Download diagnostics unavailable ({:?})",error.kind());}
    }
}
fn transport_failure(error:&reqwest::Error)->&'static str{
    if error.is_timeout(){"timeout"}else if error.is_connect(){"connection"}else if error.is_body(){"body_transfer"}else{"request"}
}
fn fetch_image(client:&Client,url:&str,target:&Path,details:&mut Value)->Result<(),String>{
    let response=client.get(url).send().map_err(|e|{
        details["stage"]=json!("request");details["category"]=json!(transport_failure(&e));
        if e.is_timeout(){"请求超时".to_string()}else{"网络请求失败".to_string()}
    })?;
    details["http"]=json!(response.status().as_u16());
    details["contentType"]=json!(response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v|v.to_str().ok()).unwrap_or("").chars().take(120).collect::<String>());
    details["contentLength"]=json!(response.content_length());
    details["redirected"]=json!(response.url().as_str()!=url);
    details["responseHost"]=json!(response.url().host_str());
    if !response.status().is_success(){details["stage"]=json!("http");return Err(format!("HTTP {}",response.status().as_u16()));}
    let bytes=response.bytes().map_err(|e|{details["stage"]=json!("body");details["category"]=json!(transport_failure(&e));"响应内容接收失败".to_string()})?;
    details["bytes"]=json!(bytes.len());
    if bytes.is_empty(){details["stage"]=json!("empty_body");return Err("服务器返回空图片（0 字节）".into());}
    details["imageFormat"]=json!(image::guess_format(&bytes).ok().map(|format|format!("{format:?}")));
    let decoded=image::load_from_memory(&bytes).map_err(|_|{details["stage"]=json!("image_decode");"响应内容不是可读取的图片".to_string()})?;
    details["width"]=json!(decoded.width());details["height"]=json!(decoded.height());
    fs::write(target,&bytes).map_err(|e|{details["stage"]=json!("file_write");details["ioKind"]=json!(format!("{:?}",e.kind()));"图片写入本地失败".to_string()})?;
    details["stage"]=json!("complete");
    Ok(())
}

#[derive(Debug)]
pub struct DownloadedPages {
    pub paths:Vec<PathBuf>,
    pub source_pages:Vec<usize>,
    pub missing:Vec<Value>,
    pub total:usize,
}
pub fn download_images(client:&Client,urls:&[String],directory:&PathBuf,log_path:&Path,mut checkpoint:impl FnMut(usize,usize)->Result<(),String>)->Result<DownloadedPages,String>{
    fs::create_dir_all(directory).map_err(|e|e.to_string())?;
    let log=DownloadLog{path:log_path.to_path_buf(),task:directory.file_name().unwrap_or_default().to_string_lossy().into_owned()};
    log.record("download_start",json!({"pages":urls.len(),"attemptsPerPage":3}));
    let mut batch=DownloadedPages{paths:Vec::new(),source_pages:Vec::new(),missing:Vec::new(),total:urls.len()};
    for (i,url) in urls.iter().enumerate(){
        checkpoint(i,urls.len())?;
        let target=directory.join(format!("{:05}.jpg",i+1));
        let mut succeeded=false;let mut last_error=String::new();
        for attempt in 1..=3 {
            checkpoint(i,urls.len())?;
            let mut details=json!({"page":i+1,"total":urls.len(),"attempt":attempt,
                "host":reqwest::Url::parse(url).ok().and_then(|u|u.host_str().map(str::to_owned)),
                "resource":identity("image",&[url])});
            log.record("page_attempt",details.clone());
            let started=Instant::now();
            let result=fetch_image(client,url,&target,&mut details);
            details["elapsedMs"]=json!(started.elapsed().as_millis() as u64);
            details["ok"]=json!(result.is_ok());log.record("page_result",details.clone());
            match result {Ok(())=>{succeeded=true;break;},Err(error)=>{last_error=error;if details["stage"]=="file_write"{return Err(format!("第 {} 页写入本地失败，请检查空间和目录权限。",i+1));}}}
        }
        if succeeded{batch.paths.push(target);batch.source_pages.push(i+1);}
        else{log.record("page_skipped",json!({"page":i+1,"reason":last_error}));batch.missing.push(json!({"page":i+1,"reason":last_error}));}
        checkpoint(i+1,urls.len())?;
    }
    if batch.paths.is_empty(){
        let reason=batch.missing.first().and_then(|v|v["reason"].as_str()).unwrap_or("平台未提供可用页面");
        log.record("download_failed",json!({"reason":reason}));return Err(format!("没有下载到可用页面（{reason}），请检查平台或登录状态。"));
    }
    log.record("download_complete",json!({"pages":batch.paths.len(),"total":batch.total,"missing":batch.missing}));Ok(batch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::Read,net::{TcpListener,TcpStream},thread};

    fn test_auth() -> Auth {
        Auth { cookie: String::new(), jwt: String::new(), user: "u".into(), tenant: "t".into() }
    }

    #[test]
    fn schedule_splits_inclusive_dates_at_week_leap_and_year_boundaries() {
        for (start, span) in [("2024-02-26", 7), ("2026-12-31", 0), ("2026-12-29", 120)] {
            let mut next = NaiveDate::parse_from_str(start, "%Y-%m-%d").unwrap();
            let end = next + Duration::days(span);
            let rows = scan_weeks(&test_auth(), start, &end.to_string(), |a, b| {
                assert_eq!(a, next.to_string());
                let last = (next + Duration::days(6)).min(end);
                assert_eq!(b, last.to_string());
                next = last + Duration::days(1);
                Ok(json!({"result":{"list":[]}}))
            }).unwrap();
            assert!(rows.is_empty());
            assert_eq!(next, end + Duration::days(1));
        }
        for end in ["2025-12-31", "2026-02-29", "2026-05-02", ""] {
            assert!(scan_weeks(&test_auth(), "2026-01-01", end, |_,_| panic!("unexpected request")).is_err());
        }
    }

    #[test]
    fn schedule_sorts_and_deduplicates_by_course_and_lesson() {
        let response = json!({"result":{"list":[
            {"day":"2026-01-03","course":[{"id":1,"course_id":1}]},
            {"day":"2026-01-02","course":[{"id":2,"course_id":1},{"id":2,"course_id":2},{"id":"2","course_id":"1"}]},
            {"day":"2026-01-01","course":[{"id":1,"course_id":1}]}
        ]}});
        let rows = scan_weeks(&test_auth(), "2026-01-01", "2026-01-02", |_,_| Ok(response.clone())).unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["day"], "2026-01-01");
        assert_ne!(rows[1]["id"], rows[2]["id"]);
    }

    #[test]
    fn malformed_lesson_fails_the_whole_scan_with_the_affected_range() {
        for course in [json!({}),json!([{"id":""}]),json!([{"id":1}])] {
            let error = scan_weeks(&test_auth(), "2026-01-01", "2026-01-09", |a,_| {
                let items = if a == "2026-01-01" { json!([{"id":1,"course_id":2}]) } else { course.clone() };
                Ok(json!({"result":{"list":[{"day":a,"course":items}]}}))
            }).unwrap_err();
            assert!(error.contains("2026-01-08 至 2026-01-09"));
        }
    }

    #[test]
    fn scan_keeps_lessons_before_and_after_an_empty_week() {
        let auth = test_auth();
        let lessons = scan_weeks(&auth, "2026-01-01", "2026-01-21", |day, _| {
            if day == "2026-01-08" {
                return Ok(json!({"success":true,"result":{"code":400,"msg":"课表为空"}}));
            }
            Ok(json!({"code":0,"result":{"list":[{"day":day,"course":[{"id":day,"course_id":1}]}]}}))
        }).unwrap();
        assert_eq!(lessons.len(), 2);
        assert_eq!(lessons[0]["day"], "2026-01-01");
        assert_eq!(lessons[1]["day"], "2026-01-15");
    }

    #[test]
    fn schedule_accepts_empty_weeks() {
        for response in [
            json!({"result":{"code":400,"msg":"课表为空","success":false}}),
            json!({"success":true,"result":{"code":400,"msg":"课表为空"}}),
            json!({"result":{"list":[]}}), json!({"result":{"list":null}}),
            json!({"code":0,"result":{}}), json!({"code":0,"result":null}),
            json!({"result":[]}), json!({"code":"200","result":{}}),
        ] {
            assert!(schedule_blocks(&response).unwrap().is_empty());
        }
    }

    #[test]
    fn schedule_rejects_errors_and_incomplete_data() {
        for response in [
            json!({"result":{"code":400,"msg":"参数错误","success":false,"list":[]}}),
            json!({"success":true,"result":{"code":400,"msg":"参数错误"}}),
            json!({"code":401,"result":{"code":400,"msg":"课表为空","success":false}}),
            json!({}), json!({"code":0}), json!({"code":401,"result":{"list":[]}}),
            json!({"code":0,"result":{"unexpected":true}}),
            json!({"success":false,"result":[]}), json!({"code":0,"result":{"list":"bad"}}),
        ] {
            assert!(schedule_blocks(&response).is_err());
        }
    }

    #[test]
    fn transcript_extracts_original_text_in_source_order() {
        let result = json!({"code":0,"list":[{"trans_type":"ainew","all_content":[
            {"Text":" 第一段。 ","TransText":"Translation","BeginSec":1},
            {"Text":" "},
            {"Text":"第二段。","BeginSec":3}
        ]}]});
        assert_eq!(parse_transcript(&result).unwrap().lines, ["第一段。", "第二段。"]);
    }

    #[test]
    fn transcript_supports_older_recognition_records() {
        let result = json!({"code":0,"list":[{"trans_type":"ai","all_content":[
            {"zhtext":"原文","entext":"Translation","time":"2026-01-01 12:00:00"}
        ]}]});
        assert_eq!(parse_transcript(&result).unwrap().lines, ["原文"]);
    }

    #[test]
    fn transcript_distinguishes_empty_results_from_platform_and_schema_errors() {
        for list in [json!([]), json!([{"all_content":null}]), json!([{"all_content":[{"Text":""}]}])] {
            assert_eq!(parse_transcript(&json!({"code":0,"list":list})).err().unwrap(), "这节课暂无语音识别文字。");
        }
        for result in [json!({"code":401}), json!({"code":0,"list":{}}), json!({"code":0,"list":[{"all_content":"invalid"}]})] {
            assert!(parse_transcript(&result).err().unwrap().starts_with("平台"));
        }
    }

    fn read_request(stream:&mut TcpStream)->Option<String>{
        // Accepted sockets may inherit nonblocking mode on Windows.
        stream.set_nonblocking(false).ok()?;stream.set_read_timeout(Some(StdDuration::from_secs(2))).ok()?;
        let mut request=Vec::new();let mut buffer=[0;4096];
        while request.len()<16384&&!request.ends_with(b"\r\n\r\n"){
            let n=stream.read(&mut buffer).ok()?;if n==0{return None;}request.extend_from_slice(&buffer[..n]);
        }
        Some(String::from_utf8_lossy(&request).into_owned())
    }

    #[test]
    fn platform_retries_transient_errors_once_and_never_exposes_request_secrets() {
        for (status, mime, expected, attempts) in [
            (503, "application/json", "", 2),
            (502, "application/json", "502", 2),
            (401, "application/json", "401", 1),
            (200, "text/html", "登录", 1),
            (200, "application/json", "解析", 1),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let url = format!("http://{}/schedule", listener.local_addr().unwrap());
            let server = thread::spawn(move || {
                let deadline = Instant::now() + StdDuration::from_secs(8);
                for attempt in 0..attempts {
                    let mut stream = loop {
                        match listener.accept() {
                            Ok((stream, _)) => break stream,
                            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                                thread::sleep(StdDuration::from_millis(10)),
                            Err(e) => panic!("expected request {attempt}: {e}"),
                        }
                    };
                    read_request(&mut stream).unwrap();
                    let (code, kind, body) = if status == 503 && attempt == 1 {
                        (200, "Application/JSON; charset=utf-8", "{}")
                    } else {
                        (status, mime, "private-payload")
                    };
                    write!(stream, "HTTP/1.1 {code} Test\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                }
            });
            let client = Client::builder().no_proxy().timeout(StdDuration::from_secs(3)).build().unwrap();
            let result = get_json(&client, &url, &[("token", "private-query")]);
            if expected.is_empty() {
                assert_eq!(result.unwrap(), json!({}));
            } else {
                let message = result.unwrap_err();
                assert!(message.contains(expected) && !message.contains("private-"), "{message}");
            }
            server.join().unwrap();
        }
    }

    fn exercise(status:u16,content_type:&str,body:Vec<u8>,attempts:usize)->(Result<DownloadedPages,String>,String){
        let listener=TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url=format!("http://{}/private-page?token=do-not-log-this",listener.local_addr().unwrap());
        let content_type=content_type.to_owned();
        let server=thread::spawn(move||{
            let deadline=Instant::now()+StdDuration::from_secs(10);let mut served=0;
            while served<attempts&&Instant::now()<deadline{
                let (mut stream,_)=match listener.accept(){Ok(pair)=>pair,Err(e) if e.kind()==std::io::ErrorKind::WouldBlock=>{thread::sleep(StdDuration::from_millis(5));continue;},Err(e)=>panic!("{e}")};
                if read_request(&mut stream).is_none(){continue;}
                write!(stream,"HTTP/1.1 {status} Test\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len()).unwrap();
                stream.write_all(&body).unwrap();served+=1;
            }
            served
        });
        let root=PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.build/test-data").join(uuid::Uuid::new_v4().simple().to_string());
        let log=root.join("logs/downloads.jsonl");
        let client=Client::builder().no_proxy().timeout(StdDuration::from_secs(3)).build().unwrap();
        let result=download_images(&client,&[url],&root.join("task"),&log,|_,_|Ok(()));
        assert_eq!(server.join().unwrap(),attempts);
        let contents=fs::read_to_string(log).unwrap();
        assert!(!contents.contains("do-not-log-this"));assert!(!contents.contains("private-page"));
        fs::remove_dir_all(root).unwrap();(result,contents)
    }
    #[test]
    fn download_diagnostics_distinguish_http_errors_without_logging_credentials(){
        let (result,log)=exercise(403,"text/html",b"private-response-must-not-be-logged".to_vec(),3);
        assert!(result.unwrap_err().contains("HTTP 403"));
        assert!(log.contains("\"stage\":\"http\""));assert!(log.contains("\"attempt\":3"));
        assert!(!log.contains("private-response-must-not-be-logged"));
    }
    #[test]
    fn download_diagnostics_distinguish_invalid_images(){
        let (result,log)=exercise(200,"text/html",b"<html>private-response-must-not-be-logged</html>".to_vec(),3);
        assert!(result.unwrap_err().contains("响应内容不是可读取的图片"));
        assert!(log.contains("\"stage\":\"image_decode\""));assert!(log.contains("text/html"));
        assert!(!log.contains("private-response-must-not-be-logged"));
    }
    #[test]
    fn download_diagnostics_record_successful_image_dimensions(){
        let mut body=std::io::Cursor::new(Vec::new());
        image::RgbImage::new(16,12).write_to(&mut body,image::ImageFormat::Png).unwrap();
        let (result,log)=exercise(200,"image/png",body.into_inner(),1);
        assert_eq!(result.ok().unwrap().paths.len(),1);assert!(log.contains("\"width\":16"));assert!(log.contains("download_complete"));
    }
    #[test]
    fn empty_page_thirty_does_not_discard_the_other_thirty_nine_pages(){
        let listener=TcpListener::bind("127.0.0.1:0").unwrap();listener.set_nonblocking(true).unwrap();
        let address=listener.local_addr().unwrap();
        let mut jpeg=std::io::Cursor::new(Vec::new());image::RgbImage::new(48,32).write_to(&mut jpeg,image::ImageFormat::Jpeg).unwrap();
        let server=thread::spawn(move||{
            let deadline=Instant::now()+StdDuration::from_secs(10);let mut count=0;
            while count<42&&Instant::now()<deadline{
                let (mut stream,_)=match listener.accept(){Ok(pair)=>pair,Err(e) if e.kind()==std::io::ErrorKind::WouldBlock=>{thread::sleep(StdDuration::from_millis(5));continue;},Err(e)=>panic!("{e}")};
                let Some(request)=read_request(&mut stream)else{continue;};
                let empty=request.starts_with("GET /30?");
                let body=if empty{&[][..]}else{jpeg.get_ref().as_slice()};
                write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",body.len()).unwrap();stream.write_all(body).unwrap();count+=1;
            }
            count
        });
        let root=PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.build/test-data").join(uuid::Uuid::new_v4().simple().to_string());
        let urls=(1..=40).map(|p|format!("http://{address}/{p}?token=do-not-log-this")).collect::<Vec<_>>();
        let client=Client::builder().no_proxy().timeout(StdDuration::from_secs(3)).build().unwrap();
        let started=Instant::now();
        let batch=download_images(&client,&urls,&root.join("task"),&root.join("downloads.jsonl"),|_,_|{
            if started.elapsed()>StdDuration::from_secs(8){Err("mock server timed out".into())}else{Ok(())}
        }).unwrap();
        assert_eq!(server.join().unwrap(),42);assert_eq!(batch.paths.len(),39);assert_eq!(batch.total,40);
        assert_eq!(batch.source_pages[29],31);assert_eq!(batch.source_pages.last(),Some(&40));
        assert_eq!(batch.missing.len(),1);assert_eq!(batch.missing[0]["page"],30);assert!(batch.missing[0]["reason"].as_str().unwrap().contains("0 字节"));
        assert!(batch.paths.iter().all(|p|p.is_file()));
        let log=fs::read_to_string(root.join("downloads.jsonl")).unwrap();assert!(!log.contains("do-not-log-this"));assert!(log.contains("empty_body"));
        fs::remove_dir_all(root).unwrap();
    }
}
