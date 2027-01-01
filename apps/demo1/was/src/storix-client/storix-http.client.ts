import { Agent } from 'undici';
import { Inject, Injectable } from '@nestjs/common';
import type { DemoWasConfig } from '../config/demo-was-config.js';
import { DEMO_WAS_CONFIG } from '../config/demo-was-config.js';
import {
  StorixApiError,
  StorixUnreachableError,
  StorixUpstreamUnauthorizedError,
} from './storix-client.errors.js';
import { storixTransport } from './storix-transport.js';

// Rust 연결은 프로세스 전역 프록시 설정을 사용하지 않는다.
const rustDispatcher = new Agent();

interface StorixErrorBody {
  readonly code: string;
  readonly message: string;
  readonly requestId: string;
}

export interface StorixRequestOptions {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly path: string;
  readonly query?: Record<string, string | undefined>;
  readonly headers?: Record<string, string>;
  readonly json?: unknown;
  readonly body?: string | Uint8Array | ReadableStream | null;
  readonly duplex?: 'half';
  readonly signal?: AbortSignal;
}

const RUST_HTTP_ERRORS: Partial<Record<number, { code: string; message: string }>> = {
  400: { code: 'STORIX_INVALID_REQUEST', message: '잘못된 Storix 요청' },
  404: { code: 'VFS_NODE_NOT_FOUND', message: 'file not found' },
  409: { code: 'VFS_ALREADY_EXISTS', message: 'destination already exists' },
  413: { code: 'VFS_FILE_TOO_LARGE', message: 'file exceeds upload limit' },
  503: { code: 'STORIX_UPSTREAM_UNAVAILABLE', message: 'Storix 요청 처리 용량 초과' },
  504: { code: 'STORIX_UPSTREAM_TIMEOUT', message: 'Storix 요청 처리 시간 초과' },
};

// Rust가 고정 문자열로 반환하는 입력 오류만 클라이언트에 전달한다.
const RUST_BAD_REQUEST_MESSAGES = new Set([
  'cursor must be below prefix',
  "If-None-Match must be a single '*'",
  'invalid Content-Length',
  'invalid Content-Type',
  'invalid namespace',
  'invalid file path',
  'could not read request body',
]);

async function rustHttpError(response: Response, method: StorixRequestOptions['method']) {
  const { status, headers } = response;
  const error = RUST_HTTP_ERRORS[status] ?? { code: 'STORIX_UPSTREAM_ERROR', message: 'Storix 처리 실패' };
  let { message } = error;
  const contentType = headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (status === 400 && contentType === 'text/plain') {
    const detail = await response.text().catch(() => '');
    if (RUST_BAD_REQUEST_MESSAGES.has(detail)) message = detail;
  } else {
    await response.body?.cancel().catch(() => undefined);
  }

  if (status === 412 && method === 'PUT') {
    return new StorixApiError(409, 'VFS_VERSION_CONFLICT', '대상 파일이 이미 있음', undefined);
  }
  if (status === 401) {
    return new StorixUpstreamUnauthorizedError('STORIX_UNKNOWN_ERROR', undefined);
  }
  return new StorixApiError(status, error.code, message, undefined, headers.get('retry-after') ?? undefined);
}

@Injectable()
export class StorixHttpClient {
  constructor(@Inject(DEMO_WAS_CONFIG) private readonly config: DemoWasConfig) {}

  async request(options: StorixRequestOptions): Promise<Response> {
    const url = new URL(options.path, this.config.storixBaseUrl);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(key, value);
      }
    }

    const headers = new Headers(options.headers);
    const rustMode = this.config.storixBackend === 'rust';
    if (rustMode) {
      headers.delete('authorization');
    } else {
      headers.set('authorization', `Bearer ${this.config.storixApiKey}`);
    }

    let body: string | Uint8Array | ReadableStream | null | undefined = options.body;
    if (options.json !== undefined) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(options.json);
    }

    let response: Response;
    try {
      // fetch(undici)는 스트리밍 요청 본문에 duplex 옵션을 요구한다.
      response = (await storixTransport.fetch(url, {
        method: options.method,
        headers,
        body,
        duplex: options.duplex,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(rustMode ? { redirect: 'error', dispatcher: rustDispatcher } : {}),
      } as Parameters<typeof storixTransport.fetch>[1])) as unknown as Response;
    } catch (cause) {
      throw new StorixUnreachableError(cause);
    }

    if (!response.ok) {
      if (rustMode) throw await rustHttpError(response, options.method);

      const errorBody = (await response.json().catch(() => null)) as StorixErrorBody | null;
      // WAS의 API 키 문제를 브라우저가 사용자 인증 실패(401)로 오해하지 않게 502로 바꾼다.
      if (response.status === 401) {
        throw new StorixUpstreamUnauthorizedError(
          errorBody?.code ?? 'STORIX_UNKNOWN_ERROR',
          errorBody?.requestId,
        );
      }
      throw new StorixApiError(
        response.status,
        errorBody?.code ?? 'STORIX_UNKNOWN_ERROR',
        errorBody?.message ?? response.statusText,
        errorBody?.requestId,
        response.headers.get('retry-after') ?? undefined,
      );
    }

    return response;
  }

  async requestJson<T>(options: StorixRequestOptions): Promise<T> {
    const response = await this.request(options);
    return (await response.json()) as T;
  }
}
