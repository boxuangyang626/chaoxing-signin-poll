type FetchType = (url: string, params?: FetchParams) => Promise<any>;
type FetchParams = {
  headers?: {
    [index: string]: any;
  };
  method?: 'POST' | 'GET';
  body?: any;
  type?: 'json' | 'text';
  timeoutMs?: number;
};

export const fetch: FetchType = async (url, params = {}) => {
  const reqHeaders: Record<string, any> = { ...(params.headers || {}) };
  let reqBody = params.body;
  const method = params.method || 'GET';
  const timeoutMs = params.timeoutMs ?? 15000;

  if (!reqHeaders['Content-Type'] && Object.prototype.toString.call(reqBody) === '[object Object]') {
    reqHeaders['Content-Type'] = 'application/json';
    reqBody = JSON.stringify(reqBody);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await globalThis.fetch(url, {
      method,
      headers: reqHeaders,
      body: reqBody,
      signal: controller.signal,
    });
    const contentType = String(res.headers.get('Content-Type') || '').toLowerCase();
    if (contentType.includes('application/json')) {
      return await res.json();
    }
    return await res.text();
  } catch (err) {
    console.error('[请求异常]', err);
    return null;
  } finally {
    clearTimeout(timer);
  }
};
