import { jest } from '@jest/globals';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { configureHttpPipeline } from '../../src/common/http-pipeline.js';
import { DEMO_WAS_CONFIG, type DemoWasConfig } from '../../src/config/demo-was-config.js';
import { StorixHttpClient } from '../../src/storix-client/storix-http.client.js';
import { storixTransport } from '../../src/storix-client/storix-transport.js';
import { transportResponse } from '../fetch-mock.js';

const config: DemoWasConfig = {
  storixBackend: 'rust',
  port: 4000,
  storixBaseUrl: 'http://127.0.0.1',
  storixApiKey: '',
  namespaceName: 'demo',
  namespaceId: 'demo',
  publicNamespaceName: 'demo-public',
  publicUrlBase: 'http://127.0.0.1',
};
const client = new StorixHttpClient(config);

function mockRustError(status: number, body: string, contentType = 'text/plain; charset=utf-8') {
  jest.spyOn(storixTransport, 'fetch').mockResolvedValueOnce(
    transportResponse(
      new Response(body, {
        status,
        headers: { 'Content-Type': contentType, 'Retry-After': '2' },
      }),
    ),
  );
}

describe('Rust 업스트림 오류', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('prefix 밖 cursor의 400 원인을 WAS JSON 메시지에 담는다', async () => {
    mockRustError(400, 'cursor must be below prefix');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DEMO_WAS_CONFIG)
      .useValue(config)
      .compile();
    const app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    try {
      configureHttpPipeline(app);
      await app.listen(0, '127.0.0.1');
      const response = await request(app.getHttpServer())
        .get('/demo-api/documents')
        .query({ cursor: 'documents/bob/file' })
        .set('x-demo-user', 'alice')
        .expect(400);
      expect(response.body).toMatchObject({
        code: 'STORIX_INVALID_REQUEST',
        message: expect.stringContaining('cursor must be below prefix'),
      });
    } finally {
      await app.close();
    }
  });

  it.each([
    [400, 'STORIX_INVALID_REQUEST', '잘못된 Storix 요청'],
    [404, 'VFS_NODE_NOT_FOUND', 'file not found'],
    [409, 'VFS_ALREADY_EXISTS', 'destination already exists'],
    [413, 'VFS_FILE_TOO_LARGE', 'file exceeds upload limit'],
    [500, 'STORIX_UPSTREAM_ERROR', 'Storix 처리 실패'],
    [503, 'STORIX_UPSTREAM_UNAVAILABLE', 'Storix 요청 처리 용량 초과'],
    [504, 'STORIX_UPSTREAM_TIMEOUT', 'Storix 요청 처리 시간 초과'],
  ])('%i 응답을 안전한 코드와 메시지로 전달한다', async (status, code, message) => {
    mockRustError(status, 'internal database path /internal/db');

    await expect(client.request({ method: 'GET', path: '/v1/demo/files' })).rejects.toMatchObject({
      status,
      code,
      message: `Storix 요청 실패(${status} ${code}): ${message}`,
      retryAfter: '2',
    });
  });

  it('Rust의 JSON 5xx 본문도 노출하지 않는다', async () => {
    mockRustError(500, JSON.stringify({ code: 'SQL_ERROR', message: 'private detail' }), 'application/json');

    await expect(client.request({ method: 'GET', path: '/v1/demo/files' })).rejects.toMatchObject({
      status: 500,
      code: 'STORIX_UPSTREAM_ERROR',
      message: 'Storix 요청 실패(500 STORIX_UPSTREAM_ERROR): Storix 처리 실패',
    });
  });

  it('PUT의 412를 기존 409 버전 충돌로 전달한다', async () => {
    mockRustError(412, 'file already exists');

    await expect(client.request({ method: 'PUT', path: '/v1/demo/files' })).rejects.toMatchObject({
      status: 409,
      code: 'VFS_VERSION_CONFLICT',
    });
  });
});
