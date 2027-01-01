import { Injectable } from '@nestjs/common';
import { DataSource, QueryDeepPartialEntity } from 'typeorm';
import { isSqliteDataSource } from '../common/db-driver.js';
import { AuditLogEntity } from './entities/audit-log.entity.js';

export interface AuditLogEntry {
  readonly requestId: string;
  readonly namespaceId: string | null;
  readonly snapshotId: string | null;
  readonly trashId?: string | null;
  readonly operation: string;
  readonly path: string | null;
  readonly detail: Record<string, unknown> | null;
  readonly caller: string | null;
  readonly status: number;
}

@Injectable()
export class AuditLogRepository {
  constructor(private readonly dataSource: DataSource) {}

  /**
   * 감사 행 하나를 저장한다.
   *
   * - PostgreSQL에서는 비동기 커밋한다. 동기 커밋은 WAL 디스크 기록이 끝날 때까지 커넥션을 점유한다.
   * - PostgreSQL이 비정상 종료하면 직전 감사 행이 사라질 수 있다. 기본 설정에서 유실 구간은 1초 미만이다.
   * - `set_config`의 세 번째 인자 `true`는 이 INSERT의 암묵적 트랜잭션에만 적용한다는 뜻이다.
   * - `RETURNING`에서 호출해 왕복 한 번으로 끝낸다. 커밋 방식은 커밋 시점의 값으로 정해진다.
   * - SQLite에는 이 설정이 없어 그대로 저장한다.
   *
   * 결정은 api ADR-0010의 "비동기 커밋".
   */
  async record(entry: AuditLogEntry): Promise<void> {
    const repo = this.dataSource.getRepository(AuditLogEntity);
    const row = repo.create({
      ...entry,
      trashId: entry.trashId ?? null,
    }) as QueryDeepPartialEntity<AuditLogEntity>;
    if (isSqliteDataSource(this.dataSource.options)) {
      await repo.insert(row);
      return;
    }
    await repo
      .createQueryBuilder()
      .insert()
      .values(row)
      .updateEntity(false)
      .returning("set_config('synchronous_commit', 'off', true)")
      .execute();
  }
}
