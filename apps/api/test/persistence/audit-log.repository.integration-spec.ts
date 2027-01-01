import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { AuditLogRepository } from '../../src/persistence/audit-log.repository.js';
import { AuditLogEntity } from '../../src/persistence/entities/audit-log.entity.js';
import { BlobEntity } from '../../src/persistence/entities/blob.entity.js';
import { IdempotencyKeyEntity } from '../../src/persistence/entities/idempotency-key.entity.js';
import { NamespaceEntity } from '../../src/persistence/entities/namespace.entity.js';
import { VfsNodeEntity } from '../../src/persistence/entities/vfs-node.entity.js';
import { ALL_MIGRATIONS } from '../../src/persistence/migrations/all-migrations.js';

describe('AuditLogRepository', () => {
  let container: StartedPostgreSqlContainer;
  let dataSource: DataSource;
  let repository: AuditLogRepository;
  let namespaceId: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('docker.io/library/postgres:16-alpine').start();
    dataSource = new DataSource({
      type: 'postgres',
      url: container.getConnectionUri(),
      synchronize: false,
      entities: [NamespaceEntity, VfsNodeEntity, BlobEntity, IdempotencyKeyEntity, AuditLogEntity],
      migrations: ALL_MIGRATIONS,
    });
    await dataSource.initialize();
    await dataSource.runMigrations();
    repository = new AuditLogRepository(dataSource);

    const namespaceRepo = dataSource.getRepository(NamespaceEntity);
    const namespace = await namespaceRepo.save(namespaceRepo.create({ name: 'audit-repo-owner' }));
    namespaceId = namespace.id;
  }, 120000);

  afterAll(async () => {
    await dataSource.destroy();
    await container.stop();
  });

  it('필수 필드와 선택 필드를 모두 채워 저장한다', async () => {
    await repository.record({
      requestId: 'req-record-full',
      namespaceId,
      snapshotId: null,
      operation: 'FsController.mv',
      path: '/a.txt',
      detail: { source: '/a.txt', destination: '/b.txt' },
      caller: 'billing-service',
      status: 200,
    });

    const rows = await dataSource
      .getRepository(AuditLogEntity)
      .find({ where: { requestId: 'req-record-full' } });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      namespaceId,
      operation: 'FsController.mv',
      path: '/a.txt',
      detail: { source: '/a.txt', destination: '/b.txt' },
      caller: 'billing-service',
      status: 200,
    });
  });

  it('선택 필드가 없으면 NULL로 저장한다', async () => {
    await repository.record({
      requestId: 'req-record-minimal',
      namespaceId: null,
      snapshotId: null,
      operation: 'NamespaceController.findAll',
      path: null,
      detail: null,
      caller: null,
      status: 200,
    });

    const rows = await dataSource
      .getRepository(AuditLogEntity)
      .find({ where: { requestId: 'req-record-minimal' } });

    expect(rows).toHaveLength(1);
    expect(rows[0].namespaceId).toBeNull();
    expect(rows[0].path).toBeNull();
    expect(rows[0].detail).toBeNull();
    expect(rows[0].caller).toBeNull();
  });

  it('snapshot ID와 null을 선택 필드로 저장한다', async () => {
    const snapshotId = '0195f6a0-7c1b-7d3e-8a4f-1234567890ab';
    await repository.record({
      requestId: 'req-record-snapshot',
      namespaceId,
      operation: 'SnapshotController.get',
      path: null,
      detail: null,
      caller: null,
      status: 200,
      snapshotId,
    });
    await repository.record({
      requestId: 'req-record-no-snapshot',
      namespaceId,
      operation: 'NamespaceController.findAll',
      path: null,
      detail: null,
      caller: null,
      status: 200,
      snapshotId: null,
    });
    const rows = await dataSource
      .getRepository(AuditLogEntity)
      .findBy([{ requestId: 'req-record-snapshot' }, { requestId: 'req-record-no-snapshot' }]);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ requestId: 'req-record-snapshot', snapshotId }),
        expect.objectContaining({ requestId: 'req-record-no-snapshot', snapshotId: null }),
      ]),
    );
  });

  it('trash ID를 저장하고 NULL 기본값을 유지한다', async () => {
    const trashId = '0195f6a0-7c1b-7d3e-8a4f-1234567890ab';
    await repository.record({
      requestId: 'req-trash',
      namespaceId,
      snapshotId: null,
      trashId,
      operation: 'VfsTrashController.restore',
      path: null,
      detail: null,
      caller: null,
      status: 200,
    });
    await repository.record({
      requestId: 'req-no-trash',
      namespaceId,
      snapshotId: null,
      operation: 'VfsTrashController.list',
      path: null,
      detail: null,
      caller: null,
      status: 200,
    });
    const rows = await dataSource
      .getRepository(AuditLogEntity)
      .findBy([{ requestId: 'req-trash' }, { requestId: 'req-no-trash' }]);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ requestId: 'req-trash', trashId }),
        expect.objectContaining({ requestId: 'req-no-trash', trashId: null }),
      ]),
    );
  });

  // 커밋 방식은 저장 결과에 드러나지 않는다.
  // 커밋 시점에 실행되는 지연 트리거가 그 트랜잭션의 synchronous_commit 값을 옮겨 적게 한다.
  describe('비동기 커밋', () => {
    let single: DataSource;

    beforeAll(async () => {
      await dataSource.query('CREATE TABLE audit_commit_probe (request_id text, mode text)');
      await dataSource.query(`
        CREATE FUNCTION probe_audit_commit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO audit_commit_probe VALUES (NEW.request_id, current_setting('synchronous_commit'));
          RETURN NEW;
        END $$`);
      await dataSource.query(`
        CREATE CONSTRAINT TRIGGER audit_commit_probe AFTER INSERT ON audit_log
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION probe_audit_commit()`);
      // 커넥션 1개짜리 풀이라 record() 뒤의 조회가 같은 커넥션을 쓴다.
      single = new DataSource({ ...dataSource.options, extra: { max: 1 } } as DataSourceOptions);
      await single.initialize();
    });

    afterAll(async () => {
      if (single?.isInitialized) await single.destroy();
      await dataSource.query('DROP TRIGGER IF EXISTS audit_commit_probe ON audit_log');
      await dataSource.query('DROP FUNCTION IF EXISTS probe_audit_commit()');
      await dataSource.query('DROP TABLE IF EXISTS audit_commit_probe');
    });

    /** 커밋 방식 시험용 감사 항목. 저장 내용은 판정에 쓰지 않는다. */
    const entry = (requestId: string, operation = 'FsController.stat') => ({
      requestId,
      namespaceId,
      snapshotId: null,
      operation,
      path: '/a.txt',
      detail: null,
      caller: null,
      status: 200,
    });

    it('감사 행만 비동기 커밋하고 커넥션의 synchronous_commit 설정을 바꾸지 않는다', async () => {
      await new AuditLogRepository(single).record(entry('req-async-commit'));

      expect(
        await single.query("SELECT mode FROM audit_commit_probe WHERE request_id = 'req-async-commit'"),
      ).toEqual([{ mode: 'off' }]);
      expect(await single.query('SHOW synchronous_commit')).toEqual([{ synchronous_commit: 'on' }]);
    });

    it('저장에 실패해도 커넥션을 돌려주고 다음 기록을 저장한다', async () => {
      const singleRepository = new AuditLogRepository(single);
      await expect(singleRepository.record(entry('req-too-long', 'x'.repeat(129)))).rejects.toThrow();

      await singleRepository.record(entry('req-after-failure'));
      expect(await single.query('SHOW synchronous_commit')).toEqual([{ synchronous_commit: 'on' }]);
      expect(
        await single
          .getRepository(AuditLogEntity)
          .findBy([{ requestId: 'req-too-long' }, { requestId: 'req-after-failure' }]),
      ).toEqual([expect.objectContaining({ requestId: 'req-after-failure' })]);
    });
  });
});
