import {
  DocumentPathEscapesRootError,
  ExternalPathResolutionError,
} from '../../src/document-archive/document-archive.errors.js';
import { resolveExternalPath, resolveInternalPath } from '../../src/document-archive/path-guard.js';

describe('resolveInternalPath', () => {
  it('alice의 경로를 alice root 아래로 변환한다', () => {
    expect(resolveInternalPath('alice', '/report.txt')).toBe('/documents/alice/report.txt');
  });

  it('bob의 경로를 bob root 아래로 변환한다', () => {
    expect(resolveInternalPath('bob', '/notes/a.txt')).toBe('/documents/bob/notes/a.txt');
  });

  it('빈 경로는 root 자체로 취급한다', () => {
    expect(resolveInternalPath('alice', '')).toBe('/documents/alice');
    expect(resolveInternalPath('alice', '/')).toBe('/documents/alice');
  });

  it('선행 슬래시가 없어도 정규화한다', () => {
    expect(resolveInternalPath('alice', 'report.txt')).toBe('/documents/alice/report.txt');
  });

  it('레거시 경로는 양 끝 공백과 빈 경로 조각을 제거한다', () => {
    expect(resolveInternalPath('alice', '  //notes///report.txt  ')).toBe(
      '/documents/alice/notes/report.txt',
    );
  });

  it('..이나 .을 포함하면 예외를 던진다', () => {
    expect(() => resolveInternalPath('alice', '../bob/secret.txt')).toThrow(DocumentPathEscapesRootError);
    expect(() => resolveInternalPath('alice', './x')).toThrow(DocumentPathEscapesRootError);
  });
});

describe('resolveExternalPath', () => {
  it('alice root 아래 경로를 외부 상대 경로로 되돌린다', () => {
    expect(resolveExternalPath('alice', '/documents/alice/reports/a.txt')).toBe('/reports/a.txt');
  });

  it('root 자체는 /로 반환한다', () => {
    expect(resolveExternalPath('alice', '/documents/alice')).toBe('/');
  });

  it('bob root 아래 경로도 동일하게 동작한다', () => {
    expect(resolveExternalPath('bob', '/documents/bob/notes/a.txt')).toBe('/notes/a.txt');
  });

  it('root 밖 internal path가 들어오면 예외를 던진다(방어적 하드닝 — 현재 호출부에서는 도달 불가능해야 정상)', () => {
    expect(() => resolveExternalPath('alice', '/documents/bob/secret.txt')).toThrow(
      ExternalPathResolutionError,
    );
  });
});
