(([key, lesson, timeout]) => {
  if (location.origin !== 'https://video.jw.scut.edu.cn') {
    window[key] = { error: '请重新连接学校平台。' };
    return;
  }
  window[key] = null;
  const publish = value => {
    if (Object.hasOwn(window, key)) window[key] = value;
  };
  void (async () => {
    try {
      let http;
      const deadline = Date.now() + Math.min(8000, timeout / 2);
      do {
        http = document.querySelector('#app')?.__vue__?.$http
          || [...document.querySelectorAll('*')].find(el => typeof el.__vue__?.$http?.get === 'function')?.__vue__?.$http;
        if (http) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      } while (Date.now() < deadline);
      if (!http) {
        publish({ error: '学校网页尚未就绪，请重试或重新连接。' });
        return;
      }
      const response = await http.get('/courseapi/v3/web-socket/search-trans-result', {
        params: { sub_id: lesson, format: 'json' },
        timeout: Math.max(1000, timeout - Math.min(8000, timeout / 2))
      });
      publish({ data: typeof response.data === 'string' ? JSON.parse(response.data) : response.data });
    } catch (error) {
      const expired = [401, 403].includes(error.response?.status);
      publish({ error: expired ? '平台会话已失效，请重新连接。' : '获取转写失败，请重试。' });
    }
  })();
})(/*ARGS*/);
