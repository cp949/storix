# DB 드라이버 이식 계층 (PostgreSQL / SQLite)

- `apps/api`는 DB 드라이버 `postgres`(기본)와 `sqlite`(단일 프로세스 소형 배포용)를 지원한다.
- 이 문서는 두 드라이버가 공유하는 코드와 갈라지는 지점의 규칙을 정한다.
- 마이그레이션·쿼리·잡을 추가하거나 고칠 때 이 규칙을 따른다.
- compose 배치는 [ADR-0022](../adr/0022-sqlite-compose-override.md), 운영 절차는 루트 `README.sqlite.md`.

## 1. 범위와 전제

- 지원 드라이버는 `postgres`와 `sqlite`다.
  - MySQL 등 다른 엔진은 지원 범위 밖이다.
  - 엔진 추가는 마이그레이션·재귀 쿼리·백업의 검증 범위를 늘린다.
  - 엔진별 비호환성 때문에 SQLite용 코드를 그대로 재사용할 수 없다.
  - 예를 들어 MySQL은 partial unique index를 지원하지 않는다.
- SQLite는 **단일 프로세스 배포 전용**이다.
  - 여러 호스트가 같은 SQLite 파일을 공유하는 구성은 지원하지 않는다.
  - 파일 락 메커니즘이 네트워크 파일시스템에서 신뢰할 수 없다는 SQLite 공식 입장이 근거다.
  - 이 제약은 코드로 강제하지 않고 문서로만 알린다.
  - 아래 SQLite 전용 처리(락 생략, GC 락 no-op, 파일 복사 복구)는 모두 이 전제 위에서 성립한다.
- SQLite 지원은 PostgreSQL 배포의 동작·설정을 바꾸지 않는다.

## 2. 드라이버 선택

| 환경변수                                             | 의미                                                        |
| ---------------------------------------------------- | ----------------------------------------------------------- |
| `STORIX_DB_DRIVER`                                   | `postgres`(기본) 또는 `sqlite`. 미설정·빈 값은 `postgres`다 |
| `STORIX_DB_SQLITE_PATH`                              | `sqlite`일 때 필수인 DB 파일 경로                           |
| `STORIX_DB_HOST`·`PORT`·`USERNAME`·`PASSWORD`·`NAME` | `postgres`일 때만 의미가 있다                               |

- `getDbDriver()`는 `postgres`·`sqlite` 외의 값을 오타로 보고 일반 `Error`로 거부한다. 대소문자와 공백은 바꾸지 않는다.
- 드라이버 판정은 `common/db-driver.ts`의 `getDbDriver()`(환경변수)와 `isSqliteDataSource()`(연결 옵션 `type === 'better-sqlite3'`)가 한다. 코드 분기는 이 둘 중 하나로만 한다.
- `loadDbConfig()`는 호출할 때마다 `process.env`를 다시 읽는다. `data-source.ts`(CLI·마이그레이션)와 `persistence.module.ts`(런타임)가 같은 함수를 써서 두 연결이 어긋나지 않게 한다.
- **엔티티 컬럼 타입은 모듈 로드 시점에 한 번 확정된다.** 컬럼 타입 상수는 `import` 시점의 `STORIX_DB_DRIVER`를 읽는다.
  - `.env`로 드라이버를 지정하는 진입점은 엔티티 모듈을 `import()`하기 전에 환경 파일을 로드한다.
  - 이 순서는 `common/bootstrap-with-env.ts`의 `bootstrapWithEnv()`가 보장한다.
  - 루트 모듈을 정적으로 `import`하면 `.env`의 드라이버가 무시되고 Postgres 타입으로 SQLite 연결이 열린다.
- 한 프로세스는 하나의 드라이버로만 동작한다. 실행 중 전환은 지원하지 않는다.

## 3. 스키마 이식

### 3.1 마이그레이션은 히스토리 하나, 파일 안에서 분기

- 드라이버별 마이그레이션 세트를 따로 두지 않는다.
- 별도 세트의 변경 누락을 막는다.
- 각 마이그레이션 파일이 `queryRunner.connection.options.type`으로 DDL을 분기한다.
- 마이그레이션 목록은 `migrations/all-migrations.ts` 하나다.

| 항목              | PostgreSQL                       | SQLite                                                        |
| ----------------- | -------------------------------- | ------------------------------------------------------------- |
| UUID 컬럼(PK·FK)  | `uuid`                           | `varchar(36)`                                                 |
| Namespace ID 컬럼 | `varchar(45) COLLATE "C"`        | `varchar(36)`(선언 길이 미적용)                               |
| 타임스탬프        | `timestamptz`, `now()`           | `datetime`, `datetime('now')`                                 |
| 바이너리          | `bytea`                          | `blob`                                                        |
| 고정 길이 문자열  | `char(n)`                        | `char(n)` 그대로(SQLite는 타입 이름을 자유롭게 받는다)        |
| 이름 형식 CHECK   | 정규식 `~ '^[a-z0-9_-]{1,128}$'` | `NOT GLOB '*[^a-z0-9_-]*' AND length(name) BETWEEN 1 AND 128` |
| `gc_state` 테이블 | 있음                             | 만들지 않음(6절)                                              |

- SQLite에서 uuid 컬럼을 `varchar(36)`으로 쓰는 것은 마이그레이션 DDL 한정이다. 이 저장소는 마이그레이션을 손으로 쓴 SQL로 관리하므로(`synchronize: false`) TypeORM의 타입 자동 정규화가 DDL 문자열에는 적용되지 않는다.
- 이름 형식 CHECK의 SQLite 표현에서 `GLOB '[a-z0-9_-]*'`는 쓰지 않는다.
  - 첫 글자만 검사하고 나머지를 전부 허용한다.
  - 허용 문자 밖의 글자가 하나라도 있으면 거부하는 `NOT GLOB '*[^...]*'` 형태여야 한다.
- 두 드라이버가 공유하는 문법은 그대로 쓴다. row-value 비교 `(name, id) > ($1, $2)`, `ON CONFLICT ... DO UPDATE`, partial unique index(`WHERE status = 'ACTIVE'`)는 SQLite에서 동일하게 동작한다.

### 3.2 ID는 앱 레이어에서 생성한다

- UUID PK는 DB default에 의존하지 않고 애플리케이션에서 생성한다.
- SQLite 스키마에는 default가 없다.
- PostgreSQL의 UUID PK default는 안전망일 뿐이며 코드 경로는 이 default를 쓰지 않는다.
- Namespace ID는 별도 규칙으로, 기존 UUID 또는 선택 prefix와 UUID v4의 하이픈 제거 표기를 애플리케이션에서 생성한다.
- 새 테이블을 추가할 때 raw `INSERT`로 PK를 DB default에 맡기지 않는다.
- TypeORM의 `save()` 경로는 `@PrimaryGeneratedColumn('uuid')`도 클라이언트에서 생성한다.

### 3.3 엔티티 컬럼 타입

`persistence/entities/dialect-column-types.ts`가 드라이버별로 갈라지는 타입을 상수로 제공한다.

| 상수                     | postgres      | sqlite     |
| ------------------------ | ------------- | ---------- |
| `BINARY_COLUMN_TYPE`     | `bytea`       | `blob`     |
| `TIMESTAMP_COLUMN_TYPE`  | `timestamptz` | `datetime` |
| `FIXED_CHAR_COLUMN_TYPE` | `char`        | `varchar`  |

- 엔티티에서 `bytea`·`timestamptz`·`char`를 직접 쓰지 않고 이 상수를 쓴다. `better-sqlite3` 드라이버는 이 타입을 지원하지 않아 `DataSource.initialize()`가 `DataTypeNotSupportedError`로 실패한다.
- 타입을 생략하는 방법은 쓰지 않는다. `@CreateDateColumn()`을 타입 없이 두면 PostgreSQL에서 `timestamp`(tz 없음)가 되어 저장 동작이 세션 타임존에 암묵적으로 의존한다.
- `uuid`·`jsonb` 컬럼은 갈라지지 않는다. `better-sqlite3` 드라이버가 `uuid`를 `varchar`로 정규화하고 `jsonb`를 JSON 직렬화·역직렬화하므로 엔티티 정의는 그대로다.

## 4. 쿼리 이식

repository의 쿼리는 가능한 한 두 드라이버가 같은 SQL을 공유한다. 갈라지는 지점은 아래로 한정한다.

드라이버별 쿼리 규칙:

- 플레이스홀더: raw SQL은 `DialectPlaceholders`(`persistence/dialect-placeholders.ts`)의 `bind()`를 쓴다.
  - PostgreSQL은 `$N`, SQLite는 `?`를 사용한다.
  - 값이 SQL에 나올 때마다 `bind()`를 호출한다.
- 배열: 공유 쿼리는 배열 타입에 의존하지 않는다.
  - 재귀 경로는 텍스트와 구분자(`path || '/' || name`)로 누적한다.
  - 애플리케이션은 누적 경로를 `split`한다.
  - 다건 삭제는 PostgreSQL에서 `ANY($1::uuid[])`, SQLite에서 `IN (?,?,…)`를 쓴다.
  - SQLite는 변수 개수 상한 때문에 `BLOB_DELETE_CHUNK_SIZE`(500) 단위로 나눈다.
- 현재 시각: 공유 SQL은 `now()` 대신 `CURRENT_TIMESTAMP`(ANSI)를 쓴다.
- `Date` 바인딩: SQLite에는 `YYYY-MM-DD HH:MM:SS` 문자열을 넘긴다.
  - `Date` 객체는 바인딩할 수 없다.
  - 문자열에 `T`·밀리초·`Z`를 넣지 않는다.
  - ISO 8601의 `T`와 DB 문자열의 공백을 섞으면 문자열 비교가 시각 순서와 어긋난다.
- raw timestamp 읽기: SQLite 결과는 `parseSqlTimestamp`를 거친다.
  - SQLite는 `Date` 대신 `YYYY-MM-DD HH:MM:SS` 문자열을 반환한다.
  - `new Date()`에 그대로 넘기면 V8이 로컬 타임존으로 해석한다.
  - `parseSqlTimestamp`는 `T`·`Z`를 보정한다.
  - TypeORM 엔티티 경로는 이 보정을 제공한다.
- 감사 행 커밋: PostgreSQL은 INSERT의 `RETURNING set_config(...)`로 비동기 커밋한다.
  - SQLite는 그대로 저장한다.
  - 결정은 api ADR-0010의 "비동기 커밋".
- `LIKE`: SQLite 연결 직후 `PRAGMA case_sensitive_like = ON`을 실행한다(`persistence.module.ts`).
  - SQLite의 기본 동작은 ASCII 대소문자를 무시한다.
  - PRAGMA는 PostgreSQL의 대소문자 구별 동작에 맞춘다.
- 재귀 CTE: 상한 `LIMIT`의 위치를 드라이버별로 나눈다.
  - PostgreSQL은 바깥 `SELECT`의 `LIMIT`에서 평가를 멈춘다.
  - SQLite는 재귀 항 안쪽 `LIMIT`에서 큐 확장을 멈춘다.
- row lock: SQLite는 `applyRowLockIfSupported` 등으로 `setLock()` 호출을 생략한다.
  - SQLite에서 호출하면 `LockNotSupportedOnGivenDriverError`다.
  - SQLite 쿼리 게이트가 쿼리를 직렬화한다.
- 읽기 snapshot: PostgreSQL은 `REPEATABLE READ`, SQLite는 기본 트랜잭션을 쓴다.

새 raw SQL은 위 항목의 드라이버 차이를 확인한다.
해당하지 않는 SQL은 분기 없이 공유한다.

## 5. 마이그레이션 실행 규칙 (SQLite)

- `queryRunner.query()`는 SQL 문 하나만 받는다. `better-sqlite3`가 멀티 스테이트먼트를 거부하므로 문장마다 호출을 나눈다.
- SQLite `DataSource`는 `migrationsTransactionMode: 'each'`를 쓴다. PostgreSQL은 기본값(`all`)을 유지한다.
- **테이블 재구성이 필요한 마이그레이션**(CHECK 제약 추가·변경. SQLite는 `ALTER TABLE ... ADD CONSTRAINT`가 없다)은 `migrations/sqlite-table-rebuild.ts`의 `withSqliteTableRebuild`·`rebuildSqliteTable`을 쓴다.
  - `PRAGMA foreign_keys=OFF`는 트랜잭션 안에서 no-op이다. 그래서 TypeORM이 여는 자동 트랜잭션을 쓰지 않고 헬퍼가 `PRAGMA` → 수동 `BEGIN`/`COMMIT`/`ROLLBACK` → `PRAGMA foreign_keys=ON`을 관리한다.
  - 이를 위해 마이그레이션 인스턴스의 `transaction` 속성을 `false`로 두어야 한다.
    - 단 `all` 모드(Postgres)에서는 `transaction`을 정의하면(`true`든 `false`든) `ForbiddenTransactionModeOverrideError`로 실패한다.
    - 따라서 클래스 필드로 대입하지 말고 **생성자에서 SQLite일 때만** 설정한다.
  - 현재 이 헬퍼를 쓰는 마이그레이션은 없다. 재구성이 필요한 변경이 생기면 이 규칙을 따른다.

## 6. GC 락

`GcLock`(PostgreSQL advisory lock과 `gc_state` 최소 실행 간격)이 막는 것은 여러 WAS 호스트가 하나의 DB를 공유하며 GC를 중복 실행하는 상황이다. SQLite는 단일 프로세스 전제라 이 문제가 없다.

- SQLite에서 `GcLock.tryAcquire`는 실제 잠금과 최소 실행 간격 판정 없이 항상 `true`를 반환하고, `markCompleted`와 `release`는 아무것도 하지 않는다. 별도 구현체로 갈아 끼우지 않고 `GcLock` 클래스 안에서 `isSqlite`로 분기한다.
- `gc_state` 테이블은 PostgreSQL에만 만든다.
- GC 실행 빈도 제어는 SQLite 범위 밖이다.

## 7. 백업·복구

`BackupJob`·`RestoreJob`은 구체 도구가 아니라 `DbDumpTool`(`jobs/db-dump.tool.ts`) 인터페이스에 의존한다. 백업·복구 모듈이 `getDbDriver()`로 구현체를 골라 주입한다.

|                | PostgreSQL (`PgDumpCliTool`) | SQLite (`SqliteDumpTool`)                      |
| -------------- | ---------------------------- | ---------------------------------------------- |
| dump 파일 이름 | `postgres.dump`              | `storix.sqlite`                                |
| 백업           | `pg_dump` 자식 프로세스      | `VACUUM INTO ?`로 경로를 바인딩한다            |
| 복구           | `pg_restore` 자식 프로세스   | 백업 파일을 `STORIX_DB_SQLITE_PATH`로 복사한다 |

SQLite 백업·복구 규칙:

- `VACUUM INTO`는 다른 연결의 읽기·쓰기 중에도 일관된 스냅샷을 만든다.
- SQLite 백업에는 외부 바이너리가 필요 없다.
- 복구는 대상의 `-wal`·`-shm`·`-journal`을 지운다. 새 메인 파일과의 불일치로 인한 손상을 막는다.

- 복구 가드(`BackupRepository.hasExistingNamespaces()`로 대상에 데이터가 있으면 강제 플래그 없이 거부)는 TypeORM 쿼리라 드라이버와 무관하게 공유한다.
- `BackupResult`·`RestoreResult`의 필드는 드라이버와 무관하다. 갈라지는 것은 dump 파일 형식뿐이다.
- SQLite 복구는 `restore-main` 프로세스가 API와 별도로 돌며 대상 파일을 쓰는 다른 연결이 없다는 전제(6절과 같은 단일 프로세스 전제)에서 성립한다.

## 8. 테스트 구조

- 같은 동작을 검증하는 테스트는 드라이버별로 따로 쓰지 않는다.
  - 본문을 `*.shared-tests.ts`의 함수(예: `runBlobRepositorySharedTests`)로 두고, PostgreSQL용 `*.integration-spec.ts`와 SQLite용 `*.sqlite.integration-spec.ts` 얇은 파일이 각각 호출한다.
  - 독립된 두 spec은 서로 어긋난다.
- SQLite spec은 `:memory:` DB로 돌아 컨테이너가 필요 없다. `pnpm --filter @cp949/storix-api test:integration:sqlite`가 `STORIX_DB_DRIVER=sqlite`를 얹은 별도 jest 실행으로 이 파일들만 고른다.
- **`STORIX_DB_DRIVER=sqlite`를 전체 `test:integration`에 전역으로 넣지 않는다.**
  - 컬럼 타입 상수는 프로세스당 한 번 고정된다.
  - 같은 워커의 PostgreSQL 통합 테스트도 `blob`·`datetime` 타입을 쓰게 된다.
  - PostgreSQL 연결은 `DataTypeNotSupportedError`로 실패한다.
- `jest.integration.config.cjs`는 SQLite env가 없으면 `*.sqlite.integration-spec.ts`를 제외한다.
- 각 SQLite spec은 `beforeAll`에서 env가 없으면 오류를 던진다.
- 같은 프로세스 안에서 드라이버를 바꿔 가며 엔티티를 재사용하는 `describe.each` 방식은 3.3의 모듈 로드 시점 고정 때문에 불가능하다.
- PostgreSQL 전용 기능(advisory lock, `pg_dump`)의 테스트는 PostgreSQL 전용으로 남는다.

## 9. 새 드라이버를 추가할 때 손대는 지점

3절의 엔티티 컬럼 상수, 3.1의 마이그레이션 분기, 4절의 방언 차이 표, 6·7절의 GC 락과 `DbDumpTool` 구현, 8절의 spec 분리다. 드라이버 판정 함수(`getDbDriver`, `isSqliteDataSource`)는 `postgres`·`sqlite` 이분법이라 함께 고쳐야 한다.

## SQLite 쿼리 게이트

TypeORM better-sqlite3 드라이버는 DataSource당 연결 하나와 QueryRunner 하나를 모든 호출자에게 재사용한다. 게이트가 없으면 다음 문제가 발생한다:

- 같은 틱에 시작한 트랜잭션은 `cannot start a transaction within a transaction`으로 실패한다.
- 뒤늦게 겹친 트랜잭션은 `SAVEPOINT`로 중첩되어 앞 트랜잭션의 롤백에 함께 사라진다.
- 트랜잭션 밖 쿼리는 열린 트랜잭션에 섞인다.

결정과 대안은 [ADR-0025](../../apps/api/docs/adr/0025-sqlite-query-gate.md)다.

- `persistence/sqlite-gate.ts`의 `installSqliteGate`가 DataSource 초기화 직후 `persistence.module.ts`의 `dataSourceFactory`에서 호출된다.
  - PostgreSQL DataSource에는 설치하지 않는다.
  - 마이그레이션과 별도 프로세스 잡의 DataSource(`AppDataSource`)도 대상이 아니다.
- 연결은 하나다.
  - `createQueryRunner`는 호출마다 새 runner를 만들고, 게이트는 트랜잭션을 연 runner를 소유자로 기록한다.
  - 소유자의 쿼리는 통과하고 그 외 쿼리는 FIFO 순서로 게이트를 한 번씩 얻는다.
  - 최상위 트랜잭션이 끝나면(COMMIT·ROLLBACK) 소유권이 풀리고 다음 대기자에게 넘어간다.
  - prepared statement 캐시는 연결 객체별로 runner 사이에 공유한다.
- 트랜잭션 콜백 안(같은 비동기 범위)에서 만든 QueryRunner는 소유 runner를 그대로 받는다. manager 없이 실행한 쿼리와 다시 연 트랜잭션이 교착하지 않고 같은 트랜잭션에 참여한다(중첩은 `SAVEPOINT`). 범위는 최상위 `dataSource.manager.transaction` 호출마다 AsyncLocalStorage로 만들고 트랜잭션이 끝나면 닫는다.
- 대기 상한은 30초(`SQLITE_GATE_WAIT_TIMEOUT_MS`)다. 넘기면 그 쿼리는 실행하지 않고 `SqliteGateTimeoutError`(503 `DB_BUSY`, `Retry-After: 1`)로 실패한다.
- 소유 runner는 트랜잭션·SAVEPOINT 깊이를 직접 센다(start 성공 +1, commit 성공 −1, rollback은 성공·실패와 무관하게 −1).
  - SQLite는 `SQLITE_FULL`·`SQLITE_IOERR`·`SQLITE_NOMEM` 등에서 트랜잭션을 자동 롤백한다. 이후 TypeORM의 `ROLLBACK`·`ROLLBACK TO SAVEPOINT`는 실패하고 `isTransactionActive`·`transactionDepth`는 그대로 남으므로 TypeORM 상태로는 해제 시점을 알 수 없다.
  - 깊이가 0이 되면 runner의 TypeORM 상태를 초기화하고 소유권을 푼다.
  - 깊이가 1 이상인데 연결의 `inTransaction`이 false이면 소유자의 쿼리를 실행하지 않고 `SqliteTransactionAbortedError`(내부 오류, 미분류 500)로 실패시킨다. 실행하면 autocommit으로 원자성이 깨진다.
  - 깊이가 0인데 연결에 트랜잭션이 남아 있으면 `ROLLBACK`을 직접 한 번 재시도한다. 그래도 남으면 소유권을 풀지 않고 error 로그를 남긴다. 이 상태는 프로세스 재시작으로만 복구한다.
- 불변식: 한 시점에 연결에서 실행 중인 쿼리 흐름은 하나다. 트랜잭션 안에서 외부 I/O를 기다리는 동안 다른 모든 요청이 대기하므로, 트랜잭션 콜백 안에 외부 I/O를 새로 넣지 않는다(현재는 스냅샷 본문 조회의 `storage.get`이 유일하다).
- 게이트는 읽기 동시성을 제공하지 않는다. 클라이언트 취소는 처리하지 않는다.

## 저장 장애 분류

`classifyPersistenceFailure`(`apps/api/src/persistence/persistence-failure.ts`)가 DB 드라이버 오류를 응답 오류로 바꾼다.
오류 code는 `STORAGE_UNAVAILABLE`(503)과 `STORAGE_FAILURE`(500) 두 가지다.
`Retry-After`는 붙이지 않는다.

| 분류                                 | 식별 값                                                                                                                                                                                                                     |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 일시 오류(503 `STORAGE_UNAVAILABLE`) | PostgreSQL SQLSTATE `08000`·`08003`·`08006`·`40001`·`40P01`·`53300`·`55P03`·`57P01`·`57P02`·`57P03`·`57014`, `SQLITE_BUSY`·`SQLITE_LOCKED`·`SQLITE_NOMEM`, Node `ECONNREFUSED`·`ECONNRESET`·`ETIMEDOUT`, pg 고정 메시지 2종 |
| 영구 오류(500 `STORAGE_FAILURE`)     | PostgreSQL `53100`·`XX001`, `SQLITE_FULL`·`SQLITE_CORRUPT`·`SQLITE_READONLY`·`SQLITE_IOERR`                                                                                                                                 |

규칙:

- better-sqlite3의 확장 결과 코드는 `BUSY`·`LOCKED`·`CORRUPT`·`IOERR` 계열만 기본 코드로 접는다.
  - `SQLITE_READONLY_RECOVERY`처럼 기본 코드와 일시성이 다른 계열은 접지 않는다.
- pg는 연결이 code 없이 끊기면 message만 있는 `Error`를 던진다.
  - `Connection terminated unexpectedly`와 `Client has encountered a connection error and is not queryable`는 `Error` 인스턴스이고 message 전체가 같을 때만 일시 오류로 본다.
  - 부분 일치와 대소문자 변형은 분류하지 않는다.
  - 종료 중 연결의 `Connection terminated`는 분류하지 않는다.
- `SQLITE_FULL`은 영구 오류다.
  - 디스크를 비우면 복구되지만 503은 같은 `Idempotency-Key`로 자동 재시도할 수 있다는 약속이다.
  - 디스크가 찬 동안 재시도하면 같은 쓰기가 계속 실패한다.
  - 그래서 운영자 개입이 필요한 500으로 둔다.
- `SQLITE_CANTOPEN`, `SQLITE_CONSTRAINT_*`, PostgreSQL `23505`는 분류하지 않는다.
  - 제약 위반은 각 호출 지점의 충돌 처리(409 등)가 맡는다.
- 분류는 DB 접근 경계에서만 한다.
  - repository 공개 연산과 DB 호출만 하는 서비스 메서드에 `@classifyPersistenceOperation`을 붙인다.
  - `DomainErrorFilter`에서 일괄 분류하지 않는다.
  - 요청 스트림이 끊긴 `ECONNRESET`과 DB 연결 오류를 구분할 수 없기 때문이다.
