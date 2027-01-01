/** 실제 WAS 라우트와 Rust HTTP 계약을 검증한다. Rust 응답만 테스트에서 대체한다. */
import { get, type Server } from 'node:http';
import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { jest } from '@jest/globals';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { configureHttpPipeline } from '../../src/common/http-pipeline.js';
import { loadDemoWasConfig, DEMO_WAS_CONFIG } from '../../src/config/demo-was-config.js';
import { storixTransport } from '../../src/storix-client/storix-transport.js';
import { transportResponse } from '../fetch-mock.js';

const namespace = '63f238da-3f8d-482d-a384-7995994271dc';
const file = { path: '/한글 &.txt', name: '한글 &.txt', type: 'FILE', size: 3, mimeType: 'text/html' };
const rustFile = {
  blob_id: 'af82f7d5-3bba-4cb6-a468-45362ca87fc6',
  size_bytes: 3,
  content_type: 'text/html',
  sha256: 'a'.repeat(64),
};

describe('WAS Rust HTTP 계약', () => {
  let app: INestApplication;
  const fetch = jest.spyOn(storixTransport, 'fetch');

  beforeAll(async () => {
    const saved = process.env;
    process.env = {
      ...saved,
      DEMO_WAS_STORIX_BACKEND: 'rust',
      DEMO_WAS_STORIX_BASE_URL: 'http://127.0.0.1:3210',
      DEMO_WAS_STORIX_API_KEY: 'never-send',
      DEMO_WAS_NAMESPACE_ID: namespace,
    };
    let config;
    try {
      config = loadDemoWasConfig();
    } finally {
      process.env = saved;
    }
    fetch.mockResolvedValue(transportResponse(Response.json({ id: 'legacy-public' })));
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DEMO_WAS_CONFIG)
      .useValue(config)
      .compile();
    app = module.createNestApplication({ bodyParser: false, logger: false });
    configureHttpPipeline(app);
    await app.init();
  });

  afterEach(() => {
    fetch.mockReset();
  });

  afterAll(async () => {
    fetch.mockRestore();
    await app.close();
  });

  it('시작 시 namespace 생성 요청을 보내지 않는다', () => {
    expect(fetch).not.toHaveBeenCalled();
  });

  it('목록 경로와 커서를 Rust에 보내고 Rust 모드와 파일 정보만 반환한다', async () => {
    fetch.mockClear().mockResolvedValueOnce(
      transportResponse(
        Response.json({
          items: [{ path: 'documents/alice/sub /한글 &.txt ', size_bytes: 3, content_type: 'text/html' }],
          next_cursor: 'next',
        }),
      ),
    );
    const response = await request(app.getHttpServer())
      .get('/demo-api/documents')
      .query({ path: '/sub ', cursor: 'a+&' })
      .set('x-demo-user', 'alice')
      .expect(200);
    expect(response.body).toEqual({
      items: [{ ...file, path: '/sub /한글 &.txt ', name: 'sub /한글 &.txt ' }],
      nextCursor: 'next',
      mode: 'rust',
    });
    expect(response.headers['cache-control']).toBe('no-store');
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe(
      `http://127.0.0.1:3210/v1/${namespace}/list?prefix=documents%2Falice%2Fsub+&after=a%2B%26`,
    );
    expect(init).toMatchObject({ method: 'GET' });
    expect(new Headers(init?.headers as Headers).has('authorization')).toBe(false);
  });

  it('첫 페이지가 비어 있어도 Rust 모드를 표시한다', async () => {
    fetch.mockResolvedValueOnce(transportResponse(Response.json({ items: [], next_cursor: null })));
    const response = await request(app.getHttpServer())
      .get('/demo-api/documents')
      .set('x-demo-user', 'alice')
      .expect(200);
    expect(response.body).toEqual({ items: [], nextCursor: null, mode: 'rust' });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('업로드에 덮어쓰기 방지 조건을 보내고 Rust 메타데이터를 변환한다', async () => {
    fetch.mockClear().mockImplementationOnce(async (_, init) => {
      expect(await new Response(init?.body as ReadableStream).text()).toBe('abc');
      return transportResponse(Response.json(rustFile, { status: 201 }));
    });
    const response = await request(app.getHttpServer())
      .put('/demo-api/documents/content')
      .query({ path: '/한글 &.txt ' })
      .set('x-demo-user', 'alice')
      .set('content-type', 'text/html')
      .send('abc')
      .expect(201);
    expect(response.body).toEqual({ ...file, path: '/한글 &.txt ', name: '한글 &.txt ' });
    const [url, init] = fetch.mock.calls[0];
    expect(new URL(String(url)).searchParams.get('path')).toBe('documents/alice/한글 &.txt ');
    expect(new URL(String(url)).pathname).toBe(`/v1/${namespace}/files`);
    expect(init?.method).toBe('PUT');
    expect(new Headers(init?.headers as Headers).get('if-none-match')).toBe('*');
  });

  it('Rust 412를 기존 업로드 충돌 계약으로 변환한다', async () => {
    fetch.mockResolvedValueOnce(transportResponse(new Response('exists', { status: 412 })));
    const response = await request(app.getHttpServer())
      .put('/demo-api/documents/content')
      .query({ path: '/existing' })
      .set('x-demo-user', 'alice')
      .send('abc')
      .expect(409);
    expect(response.body.code).toBe('VFS_VERSION_CONFLICT');
  });

  it('복사는 같은 사용자 아래의 상대 경로로 요청한다', async () => {
    fetch.mockClear().mockResolvedValueOnce(transportResponse(Response.json(rustFile, { status: 201 })));
    await request(app.getHttpServer())
      .post('/demo-api/entries/copy')
      .set('x-demo-user', 'bob')
      .send({ source: '/a ', destination: '/sub /b ' })
      .expect(204);
    const [url, init] = fetch.mock.calls[0];
    expect(new URL(String(url)).pathname).toBe(`/v1/${namespace}/copy`);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      source: 'documents/bob/a ',
      destination: 'documents/bob/sub /b ',
    });
  });

  it('삭제는 상대 파일 경로로 요청한다', async () => {
    fetch.mockClear().mockResolvedValueOnce(transportResponse(new Response(null, { status: 204 })));
    await request(app.getHttpServer())
      .delete('/demo-api/entries')
      .query({ path: '/ ' })
      .set('x-demo-user', 'bob')
      .expect(204);
    const [url, init] = fetch.mock.calls[0];
    expect(String(url)).toBe(`http://127.0.0.1:3210/v1/${namespace}/files?path=documents%2Fbob%2F+`);
    expect(init?.method).toBe('DELETE');
  });

  it('다운로드는 바이트와 파일 헤더를 전달하고 HTML도 첨부로 보낸다', async () => {
    fetch.mockClear().mockResolvedValueOnce(
      transportResponse(
        new Response('abc', {
          headers: { 'content-type': 'text/html', 'content-length': '3', 'x-content-sha256': 'a'.repeat(64) },
        }),
      ),
    );
    const response = await request(app.getHttpServer())
      .get('/demo-api/documents/content')
      .query({ path: '/한글 &.txt ' })
      .set('x-demo-user', 'alice')
      .expect(200);
    expect(response.text).toBe('abc');
    expect(response.headers).toMatchObject({
      'content-type': 'text/html',
      'content-length': '3',
      'x-content-sha256': 'a'.repeat(64),
      'x-content-type-options': 'nosniff',
      'content-security-policy': 'sandbox',
      'cache-control': 'no-store',
    });
    expect(response.headers['content-disposition']).toContain(
      "filename*=UTF-8''%ED%95%9C%EA%B8%80%20%26.txt%20",
    );
    const [url, init] = fetch.mock.calls[0];
    expect(new URL(String(url)).searchParams.get('path')).toBe('documents/alice/한글 &.txt ');
    expect(init?.redirect).toBe('error');
  });

  it('첫 다운로드 청크를 읽기 전에 실패하면 502 JSON을 반환한다', async () => {
    fetch.mockResolvedValueOnce(
      transportResponse(
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error('upstream stream failed'));
            },
          }),
          { headers: { 'content-length': '3' } },
        ),
      ),
    );
    const response = await request(app.getHttpServer())
      .get('/demo-api/documents/content')
      .query({ path: '/broken' })
      .set('x-demo-user', 'alice')
      .expect(502);
    expect(response.body).toMatchObject({ code: 'HTTP_ERROR' });
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.headers['content-disposition']).toBeUndefined();
  });

  it('빈 다운로드는 길이 0인 첨부 파일을 반환한다', async () => {
    fetch.mockResolvedValueOnce(
      transportResponse(
        new Response(new Uint8Array(), { headers: { 'content-length': '0', 'content-type': 'text/plain' } }),
      ),
    );
    const response = await request(app.getHttpServer())
      .get('/demo-api/documents/content')
      .query({ path: '/empty.txt' })
      .set('x-demo-user', 'alice')
      .expect(200);
    expect(response.text).toBe('');
    expect(response.headers['content-length']).toBe('0');
    expect(response.headers['content-disposition']).toMatch(
      /^attachment; filename=(?:empty\.txt|"empty\.txt")$/,
    );
  });

  it('다운로드 중 브라우저가 종료하면 upstream 읽기를 취소한다', async () => {
    const streamEvents = new EventEmitter();
    const cancelled = once(streamEvents, 'cancelled');
    fetch.mockClear().mockResolvedValueOnce(
      transportResponse(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1]));
            },
            cancel() {
              streamEvents.emit('cancelled');
            },
          }),
        ),
      ),
    );
    const server: Server = app.getHttpServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      await new Promise<void>((resolve, reject) => {
        const client = get(
          {
            host: '127.0.0.1',
            port: (server.address() as AddressInfo).port,
            path: '/demo-api/documents/content?path=/a',
            headers: { 'x-demo-user': 'alice' },
          },
          (response) => {
            if (response.statusCode !== 200) {
              response.resume();
              reject(new Error(`다운로드 상태: ${response.statusCode}`));
              return;
            }
            response.once('data', () => {
              response.destroy();
              resolve();
            });
          },
        );
        client.on('error', reject);
      });
      await cancelled;
      expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('다운로드의 사용자 헤더와 경로 검사를 먼저 수행한다', async () => {
    fetch.mockClear();
    await request(app.getHttpServer()).get('/demo-api/documents/content').expect(400);
    await request(app.getHttpServer())
      .get('/demo-api/documents/content')
      .query({ path: '/../bob/a' })
      .set('x-demo-user', 'alice')
      .expect(403);
    await request(app.getHttpServer())
      .get('/demo-api/documents')
      .query({ path: '/./sub ' })
      .set('x-demo-user', 'alice')
      .expect(403);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['put', '/demo-api/documents/content?path=//', 'abc'],
    ['get', '/demo-api/documents/content?path=/', ''],
    ['post', '/demo-api/entries/copy', { source: '/', destination: '/a' }],
    ['post', '/demo-api/entries/copy', { source: '/a', destination: '/' }],
    ['delete', '/demo-api/entries?path=/', ''],
    ['delete', '/demo-api/entries?path=', ''],
  ] as const)('Rust 파일 작업 %s %s는 사용자 루트에 접근하지 않는다', async (method, route, body) => {
    fetch.mockClear();
    await request(app.getHttpServer())[method](route).set('x-demo-user', 'alice').send(body).expect(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['post', '/demo-api/directories', { path: '/a' }],
    ['post', '/demo-api/entries/move', { source: '/a', destination: '/b' }],
    ['delete', '/demo-api/entries?path=/a&recursive=true', {}],
    ['post', '/demo-api/documents/download', { path: '/a' }],
    ['post', '/demo-api/documents/publish?path=/a', {}],
    ['delete', '/demo-api/documents/publish?path=/a', {}],
    ['patch', '/demo-api/documents/mime-type', { path: '/a', mimeType: 'text/plain' }],
    [
      'post',
      '/demo-api/documents/upload-sessions',
      { path: '/a', sizeBytes: '1', mimeType: 'text/plain', ifAbsent: true },
    ],
    ['get', '/demo-api/documents/upload-sessions/session', {}],
    ['get', '/demo-api/documents/search', {}],
  ] as const)('Rust에서 지원하지 않는 %s %s를 upstream에 보내지 않는다', async (method, route, body) => {
    fetch.mockClear();
    await request(app.getHttpServer())[method](route).set('x-demo-user', 'alice').send(body).expect(501);
    expect(fetch).not.toHaveBeenCalled();
  });
});
