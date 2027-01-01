import { DemoUser } from './demo-user.js';
import {
  DocumentFileRequiredError,
  DocumentPathEscapesRootError,
  ExternalPathResolutionError,
} from './document-archive.errors.js';

const ROOT_BY_USER: Record<DemoUser, string> = {
  alice: '/documents/alice',
  bob: '/documents/bob',
};

/** 사용자 루트를 앞에 붙인다. Rust 키의 공백을 보존하고 파일 작업에는 루트 자체를 허용하지 않는다. */
export function resolveInternalPath(
  user: DemoUser,
  requestedPath: string,
  rustScope?: 'file' | 'prefix',
): string {
  const path = rustScope ? requestedPath : requestedPath.trim();
  const segments = path.split('/').filter((segment) => segment.length > 0);

  if (segments.includes('..') || segments.includes('.')) {
    throw new DocumentPathEscapesRootError(requestedPath);
  }

  if (rustScope === 'file' && segments.length === 0) {
    throw new DocumentFileRequiredError();
  }

  const suffix = segments.length === 0 ? '' : `/${segments.join('/')}`;
  return `${ROOT_BY_USER[user]}${suffix}`;
}

export function resolveExternalPath(user: DemoUser, internalPath: string): string {
  const root = ROOT_BY_USER[user];
  if (internalPath === root) {
    return '/';
  }
  if (!internalPath.startsWith(`${root}/`)) {
    throw new ExternalPathResolutionError(internalPath);
  }
  return internalPath.slice(root.length);
}
