import { MAX_TCP_PORT, parseOptionalString, parsePositiveInt, requireEnv } from '../common/env-parsing.js';

const NAMESPACE_ID =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?:[a-z][a-z0-9_-]{0,11}_)?[0-9a-f]{32})$/;

export interface DemoWasConfig {
  readonly storixBackend?: 'rust';
  readonly bindHost?: '127.0.0.1';
  readonly port: number;
  readonly storixBaseUrl: string;
  readonly storixApiKey: string;
  readonly namespaceName: string;
  readonly namespaceId: string | undefined;
  readonly publicNamespaceName: string;
  readonly publicUrlBase: string;
}

export const DEMO_WAS_CONFIG = Symbol('DEMO_WAS_CONFIG');

function parseNamespaceId(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (!NAMESPACE_ID.test(value)) {
    throw new Error('잘못된 Namespace ID 환경변수 값: DEMO_WAS_NAMESPACE_ID');
  }
  return value;
}

function rustBaseUrl(value: string): string {
  const url = URL.parse(value);
  // IP 리터럴만 허용해 DNS나 hosts 파일에 의존하지 않는다.
  if (
    url === null ||
    value !== value.trim() ||
    !/^https?:\/\/(?:127\.[0-9]+\.[0-9]+\.[0-9]+|\[::1\])(?::[0-9]+)?\/?$/.test(value) ||
    !(url.hostname.startsWith('127.') || url.hostname === '[::1]')
  ) {
    throw new Error('Rust 모드의 DEMO_WAS_STORIX_BASE_URL은 loopback IP의 HTTP(S) origin이어야 함');
  }
  return url.origin;
}

function requireRustNamespaceId(): string {
  const value = requireEnv('DEMO_WAS_NAMESPACE_ID');
  if (value.length > 63 || /[^a-z0-9_-]/.test(value)) {
    throw new Error('잘못된 Rust Namespace ID 환경변수 값: DEMO_WAS_NAMESPACE_ID');
  }
  return value;
}

export function loadDemoWasConfig(): DemoWasConfig {
  const rustMode = process.env.DEMO_WAS_STORIX_BACKEND === 'rust';
  const baseUrl = requireEnv('DEMO_WAS_STORIX_BASE_URL');
  const storixBaseUrl = rustMode ? rustBaseUrl(baseUrl) : baseUrl;

  return {
    ...(rustMode ? { storixBackend: 'rust', bindHost: '127.0.0.1' } : {}),
    port: parsePositiveInt(process.env.DEMO_WAS_PORT, 4000, MAX_TCP_PORT),
    storixBaseUrl,
    storixApiKey: rustMode ? '' : requireEnv('DEMO_WAS_STORIX_API_KEY'),
    namespaceName: parseOptionalString(process.env.DEMO_WAS_NAMESPACE_NAME) ?? 'demo',
    namespaceId: rustMode ? requireRustNamespaceId() : parseNamespaceId(process.env.DEMO_WAS_NAMESPACE_ID),
    publicNamespaceName: parseOptionalString(process.env.DEMO_WAS_PUBLIC_NAMESPACE_NAME) ?? 'demo-public',
    publicUrlBase: parseOptionalString(process.env.DEMO_WAS_PUBLIC_URL_BASE) ?? storixBaseUrl,
  };
}
