# Sentinel Lite: real-time card-transaction risk scoring

Sentinel Lite is a small backend that scores card transactions for fraud risk:

- A client submits a transaction to the `api` service, which validates it, puts it on a queue and answers at once.
- The `scorer` service takes it from the queue, computes a risk score from explainable rules and a CPU-heavy model, stores an `approve`, `review` or `block` decision, and sends an alert for `block`.
- The scorer can also replay a large CSV file of past transactions, as a stream.

## Documentation

| Topic | Document |
| --- | --- |
| Architecture: components, communication flow, data storage, scalability, trade-offs | [docs/architecture.md](docs/architecture.md) |
| AWS: services, IAM, config and secrets, logging, health checks, deployment | [docs/aws.md](docs/aws.md) |
| Performance: bottlenecks found and before/after measurements | [docs/performance.md](docs/performance.md) |
| Solution design: real-time fraud detection for a bank (the larger design this project is a slice of) | [docs/solution-design.md](docs/solution-design.md) |

All data is synthetic, and the model is a stand-in with a realistic CPU cost, not a real fraud model.

## Architecture in one picture

```mermaid
flowchart LR
  client([Client]) -->|POST /transactions| api[api service]
  api -->|TransactionSubmitted event| queue[(SQS queue + DLQ)]
  queue --> scorer[scorer service<br/>worker_threads pool]
  scorer --> table[(DynamoDB decisions)]
  scorer -->|block| topic[(SNS email alert)]
  bucket[(S3 CSV files)] -->|stream| scorer
  client -->|GET /decisions/:id| scorer
```

The two services never call each other; they communicate only through the queue. Each service is layered, and AWS is reached only through ports with two adapters each (`ADAPTERS=local` or `ADAPTERS=aws`), so everything also runs locally with no AWS account. Details: [docs/architecture.md](docs/architecture.md).

## Run it locally

Requirements: Node.js 22 (see [`.nvmrc`](.nvmrc)). No AWS account and no Docker needed.

```bash
npm ci
npm run build
npm run start:scorer     # terminal 1, port 3001
npm run start:api        # terminal 2, port 3000
```

Try it (the local API key is `local-dev-key`; see [`.env.example`](.env.example)):

```bash
curl -X POST http://localhost:3000/transactions \
  -H "content-type: application/json" -H "x-api-key: local-dev-key" \
  -d '{"transactionId":"t-1","cardRef":"card-1","amount":7500,"currency":"USD","merchantCategory":"7995","country":"BR","homeCountry":"EG","channel":"online","occurredAt":"2026-12-14T02:30:00Z"}'

curl -H "x-api-key: local-dev-key" http://localhost:3001/decisions/t-1
```

## Commands

| Command | What it does |
| --- | --- |
| `npm test` | Builds, then runs the unit, adapter, end-to-end and template tests |
| `npm run verify` | Tests, architecture boundary check, local smoke test, performance-table check |
| `npm run bench` | Load and memory benchmarks plus the CPU profile; rewrites the tables in [docs/performance.md](docs/performance.md) |
| `npm run smoke:aws` | Smoke test against the deployed stack; writes a record to [`evidence/aws/`](evidence/aws/) |
| `npm run test:integration` | Integration tests of the AWS adapters against LocalStack (needs Docker; see below) |

Deployment to AWS (one CloudFormation template, uploaded in the console): [docs/aws.md, section 6](docs/aws.md#6-deployment-process).

## Integration tests with LocalStack

`npm test` checks the AWS adapters against mocked SDK clients. The integration tests run the same adapters against the AWS APIs emulated by [LocalStack](https://github.com/localstack/localstack) in Docker: SQS (including the dead-letter queue after 3 receives), DynamoDB conditional writes, S3 whole and streamed reads, SNS delivery to a subscriber, SSM Parameter Store and Secrets Manager, CloudWatch metrics, and the scorer flow from the queue to DynamoDB and SNS.

```bash
docker compose up -d          # starts LocalStack 4.14.0 on 127.0.0.1:4566 (first pull is about 1 GB)
npm run test:integration
docker compose down
```

The image version is pinned: later LocalStack images need an account and an auth token.

## Repository layout

| Path | Contents |
| --- | --- |
| [`src/api/`](src/api/) | `api` service: HTTP intake, publishes events |
| [`src/scorer/`](src/scorer/) | `scorer` service: consumer, scoring (domain and worker pool), decisions, imports, HTTP |
| [`src/shared/`](src/shared/) | Event contract and validator, ports, config, logging, health, runtime metrics |
| [`src/adapters/`](src/adapters/) | `local/` and `aws/` adapters for each port |
| [`src/probe/`](src/probe/) | Health heartbeat for the CloudWatch alarm |
| [`test/`](test/) | Tests (Node.js test runner) |
| [`scripts/`](scripts/) | Benchmarks, table renderer, smoke tests, repository checks |
| [`infra/`](infra/) | CloudFormation template and deploy script |
| [`docker-compose.yml`](docker-compose.yml) | LocalStack for the integration tests |
| [`results/raw/`](results/raw/) | Raw benchmark results (JSON) and CPU profiles |
| [`evidence/aws/`](evidence/aws/) | Records captured from the deployed stack |
| [`docs/`](docs/) | Architecture, AWS, performance, solution design |
