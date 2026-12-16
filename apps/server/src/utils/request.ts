import http, { ClientRequestArgs } from 'http';
import https from 'https';
import zlib from 'zlib';

enum RequestMethod {
  GET = 'GET',
  POST = 'POST',
  PUT = 'PUT',
  DELETE = 'DELETE',
}

type RequestMethodType = RequestMethod | string;

interface RequestOptions {
  headers?: ClientRequestArgs['headers'];
  method?: RequestMethodType;
  gzip?: boolean;
  timeout?: number;
}

interface ResponseType {
  data: any;
  headers: http.IncomingHttpHeaders;
  statusCode?: number;
}

/**
 * @param url 接口地址
 * @param options headers, method 参数配置
 * @param payload 当进行POST请求时传入数据
 * @returns
 */
const request = (url: string, options: RequestOptions, payload?: any): Promise<ResponseType> => {
  // 设置默认值
  const method = options.method || 'GET';
  const timeout = options.timeout ?? 15000;

  const protocol = url.startsWith('https') ? https : http;

  const result = new Promise<ResponseType>((resolve, reject) => {
    let data = '';
    let settled = false;

    const safeResolve = (value: ResponseType) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    const safeReject = (err: unknown) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    const req = protocol.request(url, { headers: options.headers, method }, (res) => {
      const contentEncoding = String(res.headers['content-encoding'] || '').toLowerCase();
      if (options.gzip && contentEncoding.includes('gzip')) {
        // 若启用了gzip且响应头确认为gzip压缩，进行解压再返回
        const gzip = zlib.createGunzip();
        res.on('error', (e) => {
          safeReject(e);
        });
        gzip.on('error', (e) => {
          safeReject(e);
        });
        res.pipe(gzip);
        gzip.on('data', (chunk) => {
          data += chunk;
        });
        gzip.on('end', () => {
          safeResolve({ data, headers: res.headers, statusCode: res.statusCode });
        });
      } else {
        // 返回内容为字符串的情况下直接拼接返回
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          safeResolve({ data, headers: res.headers, statusCode: res.statusCode });
        });
        res.on('error', (e) => {
          safeReject(e);
        });
      }
    });

    req.on('error', (e) => {
      safeReject(e);
    });

    if (timeout > 0) {
      req.setTimeout(timeout, () => {
        req.destroy(new Error(`Request timeout (${timeout}ms): ${url}`));
      });
    }

    try {
      if (method === RequestMethod.POST && payload !== undefined) {
        if (Object.prototype.toString.call(payload) === '[object Object]') req.write(JSON.stringify(payload));
        else req.write(payload);
      }
      req.end();
    } catch (e) {
      safeReject(e);
    }
  });

  return result;
};

const cookieSerialize = ({ ...args }) => {
  return `fid=${args.fid}; uf=${args.uf}; _d=${args._d}; UID=${args._uid || args.UID}; vc3=${args.vc3};`;
};

export { request, cookieSerialize };
