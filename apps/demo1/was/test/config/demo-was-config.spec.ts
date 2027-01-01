import { loadDemoWasConfig } from '../../src/config/demo-was-config.js';

const REQUIRED_KEYS = ['DEMO_WAS_STORIX_BASE_URL', 'DEMO_WAS_STORIX_API_KEY'] as const;
const ALL_KEYS = [
  ...REQUIRED_KEYS,
  'DEMO_WAS_PORT',
  'DEMO_WAS_STORIX_BACKEND',
  'DEMO_WAS_NAMESPACE_NAME',
  'DEMO_WAS_NAMESPACE_ID',
  'DEMO_WAS_PUBLIC_NAMESPACE_NAME',
  'DEMO_WAS_PUBLIC_URL_BASE',
] as const;

describe('loadDemoWasConfig', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ALL_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ALL_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  it('필수 값이 없으면 예외를 던진다', () => {
    expect(() => loadDemoWasConfig()).toThrow();
  });

  it('필수 값만 있으면 기본값으로 나머지를 채운다', () => {
    process.env.DEMO_WAS_STORIX_BASE_URL = 'http://localhost:3000';
    process.env.DEMO_WAS_STORIX_API_KEY = 'test-key';

    expect(loadDemoWasConfig()).toEqual({
      port: 4000,
      storixBaseUrl: 'http://localhost:3000',
      storixApiKey: 'test-key',
      namespaceName: 'demo',
      namespaceId: undefined,
      publicNamespaceName: 'demo-public',
      publicUrlBase: 'http://localhost:3000',
    });
  });

  it('오버라이드 값을 그대로 사용한다', () => {
    process.env.DEMO_WAS_STORIX_BASE_URL = 'http://storix:3000';
    process.env.DEMO_WAS_STORIX_API_KEY = 'key';
    process.env.DEMO_WAS_PORT = '5000';
    process.env.DEMO_WAS_NAMESPACE_NAME = 'demo-custom';
    process.env.DEMO_WAS_PUBLIC_NAMESPACE_NAME = 'demo-custom-public';
    process.env.DEMO_WAS_PUBLIC_URL_BASE = 'http://localhost:8080';

    expect(loadDemoWasConfig()).toEqual({
      port: 5000,
      storixBaseUrl: 'http://storix:3000',
      storixApiKey: 'key',
      namespaceName: 'demo-custom',
      namespaceId: undefined,
      publicNamespaceName: 'demo-custom-public',
      publicUrlBase: 'http://localhost:8080',
    });
  });

  it.each(['4000abc', '0x1F90', '1e3', '65536'])('DEMO_WAS_PORT가 %j면 설정 로딩을 거부한다', (value) => {
    process.env.DEMO_WAS_STORIX_BASE_URL = 'http://localhost:3000';
    process.env.DEMO_WAS_STORIX_API_KEY = 'test-key';
    process.env.DEMO_WAS_PORT = value;

    expect(() => loadDemoWasConfig()).toThrow('잘못된 정수 환경변수 값');
  });

  it('고정 private namespace UUID를 읽는다', () => {
    process.env.DEMO_WAS_STORIX_BASE_URL = 'http://localhost:3000';
    process.env.DEMO_WAS_STORIX_API_KEY = 'test-key';
    process.env.DEMO_WAS_NAMESPACE_ID = '63f238da-3f8d-482d-a384-7995994271dc';

    expect(loadDemoWasConfig().namespaceId).toBe('63f238da-3f8d-482d-a384-7995994271dc');
  });

  it.each(['not-a-uuid', ' 63f238da-3f8d-482d-a384-7995994271dc', '63F238DA-3F8D-482D-A384-7995994271DC'])(
    '잘못된 private namespace ID 형식 %s는 시작 시 거부한다',
    (value) => {
      process.env.DEMO_WAS_STORIX_BASE_URL = 'http://localhost:3000';
      process.env.DEMO_WAS_STORIX_API_KEY = 'test-key';
      process.env.DEMO_WAS_NAMESPACE_ID = value;

      expect(() => loadDemoWasConfig()).toThrow(/DEMO_WAS_NAMESPACE_ID/);
    },
  );

  describe('Rust 설정', () => {
    beforeEach(() => {
      process.env.DEMO_WAS_STORIX_BACKEND = 'rust';
      process.env.DEMO_WAS_STORIX_BASE_URL = 'http://127.0.0.1:3210';
      process.env.DEMO_WAS_NAMESPACE_ID = 'demo-1_private';
    });

    it('API 키 없이 Rust 전용 namespace ID로 시작한다', () => {
      expect(loadDemoWasConfig().namespaceId).toBe('demo-1_private');
    });

    it.each(['', 'A', 'a.b', 'a'.repeat(64), 'a\n'])('잘못된 Rust namespace ID %j를 거부한다', (id) => {
      process.env.DEMO_WAS_NAMESPACE_ID = id;
      process.env.DEMO_WAS_STORIX_API_KEY = 'unused';
      expect(() => loadDemoWasConfig()).toThrow(/DEMO_WAS_NAMESPACE_ID/);
    });

    it('Rust 모드에는 namespace ID가 필수다', () => {
      delete process.env.DEMO_WAS_NAMESPACE_ID;
      process.env.DEMO_WAS_STORIX_API_KEY = 'unused';
      expect(() => loadDemoWasConfig()).toThrow(/DEMO_WAS_NAMESPACE_ID/);
    });

    it.each([
      'http://0.0.0.0:3210',
      'http://127.0.0.1.example:3210',
      'http://127.0.0.1@remote.example',
      'http://user:pass@127.0.0.1:3210',
      'http://localhost.example:3210',
      'ftp://127.0.0.1',
    ])('loopback HTTP 주소만 허용한다 (%s)', (url) => {
      process.env.DEMO_WAS_STORIX_BASE_URL = url;
      process.env.DEMO_WAS_NAMESPACE_ID = '63f238da-3f8d-482d-a384-7995994271dc';
      process.env.DEMO_WAS_STORIX_API_KEY = 'unused';
      expect(() => loadDemoWasConfig()).toThrow(/DEMO_WAS_STORIX_BASE_URL/);
    });
  });
});
