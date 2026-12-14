# Architecture

This document describes the architecture: the components, the communication flow, data storage, scalability and the main trade-offs, and the architecture concepts the code applies. Each claim is labelled:

- **Implemented**: in the code, with a link.
- **Deployed**: run on AWS; the record is in [`evidence/aws/`](../evidence/aws/).
- **Proposed**: a design option that was not built.

The full, larger design for a bank is in [solution-design.md](solution-design.md). This repository builds a small slice of that design.

## 1. What the system does

Sentinel Lite scores card transactions asynchronously. A client submits a transaction to the `api` service. The `api` validates it and publishes a `TransactionSubmitted` event to a queue, then answers `202 Accepted`. The `scorer` service consumes the event and computes a risk score from two parts:

- Explainable rules, worth 0-60 points.
- A synthetic CPU-heavy model, worth 0-40 points.

The scorer stores one decision per transaction (`approve`, `review` or `block`) and publishes an alert for `block`. The scorer also replays historical transactions from a CSV file in object storage and stores one summary report per replay.

The model is synthetic: a fixed-weight neural network evaluated many times with deterministic noise ([`src/scorer/domain/risk-model.ts`](../src/scorer/domain/risk-model.ts)). It stands in for model inference so that scoring has a realistic CPU cost. It makes no fraud-accuracy claim, and all data is synthetic.

## 2. Components

```mermaid
flowchart LR
  client([Client])
  subgraph api["api service (NestJS, port 3000)"]
    tc[TransactionsController]
    ts[TransactionsService]
    qp[[QueuePublisher port]]
  end
  subgraph scorer["scorer service (NestJS, port 3001)"]
    cons[TransactionConsumer]
    ds[DecisionService]
    ss[ScoringService]
    pool[(worker_threads pool)]
    dom[Domain: rules + model]
    is[ImportService]
    ctl[Decisions / Imports / Score / Metrics controllers]
    st[[DecisionStore port]]
    al[[AlertPublisher port]]
    os[[ObjectStore port]]
  end
  queue[(SQS queue + DLQ)]
  table[(DynamoDB table)]
  topic[(SNS alerts topic)]
  bucket[(S3 bucket)]

  client -->|POST /transactions| tc --> ts --> qp --> queue
  queue --> cons --> ds --> ss --> pool --> dom
  ds --> st --> table
  ds --> al --> topic
  client -->|GET /decisions, POST /imports| ctl
  ctl --> is --> os --> bucket
  is --> st
```

| Diagram node | Code or template resource |
| --- | --- |
| TransactionsController, TransactionsService | [`src/api/transactions/transactions.controller.ts`](../src/api/transactions/transactions.controller.ts), [`src/api/transactions/transactions.service.ts`](../src/api/transactions/transactions.service.ts) |
| Ports (QueuePublisher, DecisionStore, AlertPublisher, ObjectStore) | [`src/shared/ports/index.ts`](../src/shared/ports/index.ts) |
| TransactionConsumer | [`src/scorer/consumer/transaction-consumer.service.ts`](../src/scorer/consumer/transaction-consumer.service.ts) |
| DecisionService | [`src/scorer/decisions/decision.service.ts`](../src/scorer/decisions/decision.service.ts) |
| ScoringService, worker pool | [`src/scorer/scoring/scoring.service.ts`](../src/scorer/scoring/scoring.service.ts), [`src/scorer/scoring/score.worker.ts`](../src/scorer/scoring/score.worker.ts) |
| Domain: rules and model | [`src/scorer/domain/`](../src/scorer/domain/) |
| ImportService | [`src/scorer/imports/import.service.ts`](../src/scorer/imports/import.service.ts) |
| Scorer controllers | [`src/scorer/http/scorer.controllers.ts`](../src/scorer/http/scorer.controllers.ts) |
| SQS queue and DLQ | `TransactionsQueue`, `TransactionsDeadLetterQueue` in [`infra/template.yaml`](../infra/template.yaml); adapter [`src/adapters/aws/sqs-queue.ts`](../src/adapters/aws/sqs-queue.ts) |
| DynamoDB table | `DecisionsTable`; adapter [`src/adapters/aws/dynamo-decision-store.ts`](../src/adapters/aws/dynamo-decision-store.ts) |
| SNS alerts topic | `AlertsTopic`; adapter [`src/adapters/aws/sns-alert-publisher.ts`](../src/adapters/aws/sns-alert-publisher.ts) |
| S3 bucket | `ImportsBucket`; adapter [`src/adapters/aws/s3-object-store.ts`](../src/adapters/aws/s3-object-store.ts) |

## 3. Architecture concepts applied

Four concepts are applied: layered, event-driven, microservices and cloud-native. Hexagonal architecture (ports and adapters) is used as well, as an additional concept.

### 3.1 Layered architecture (Implemented)

Inside each service, requests pass through layers that each have one job. A layer calls only the layer below it.

| Layer | api | scorer |
| --- | --- | --- |
| Presentation (HTTP, validation, auth) | [`TransactionsController`](../src/api/transactions/transactions.controller.ts), [`TransactionBodyPipe`](../src/shared/http/transaction-body.pipe.ts), [`ApiKeyGuard`](../src/shared/http/api-key.guard.ts) | [`scorer.controllers.ts`](../src/scorer/http/scorer.controllers.ts), [`TransactionConsumer`](../src/scorer/consumer/transaction-consumer.service.ts) (the queue is an input too) |
| Application (use cases) | [`TransactionsService`](../src/api/transactions/transactions.service.ts) | [`DecisionService`](../src/scorer/decisions/decision.service.ts), [`ImportService`](../src/scorer/imports/import.service.ts), [`ScoringService`](../src/scorer/scoring/scoring.service.ts) |
| Domain (pure business rules) | (none; the api has no scoring logic) | [`rules.ts`](../src/scorer/domain/rules.ts), [`risk-model.ts`](../src/scorer/domain/risk-model.ts), [`score.ts`](../src/scorer/domain/score.ts) |
| Infrastructure (adapters) | [`src/adapters/`](../src/adapters/) | [`src/adapters/`](../src/adapters/) |

The domain layer does no I/O and imports no framework or SDK. [`scripts/check-boundaries.mjs`](../scripts/check-boundaries.mjs) checks this on every `npm run verify`.

### 3.2 Event-driven architecture (Implemented, Deployed)

- The `api` never calls the `scorer`. It publishes a versioned event, `TransactionSubmitted` ([`src/shared/contracts/transaction.ts`](../src/shared/contracts/transaction.ts)), to SQS and returns `202 Accepted`.
- The scorer consumes events with a long-polling loop. It holds at most as many messages as it can process at once, so a slow scorer applies backpressure to the queue instead of being flooded ([`src/adapters/aws/sqs-queue.ts`](../src/adapters/aws/sqs-queue.ts)).
- A `block` decision becomes an alert event on SNS, which delivers it by email.
- Failure handling:
  - SQS delivers at least once. A conditional write (`attribute_not_exists(pk)`) makes decisions idempotent, and an alert is sent only for a newly created decision ([`DecisionService`](../src/scorer/decisions/decision.service.ts), test `stores a decision once and ignores a redelivered duplicate` in [`test/decisions.test.ts`](../test/decisions.test.ts)).
  - A message that fails 3 times moves to the dead-letter queue (`RedrivePolicy` in [`infra/template.yaml`](../infra/template.yaml)).
  - Alerts are capped per minute ([`alert-throttle.ts`](../src/scorer/decisions/alert-throttle.ts)).

### 3.3 Microservices (Implemented, Deployed)

`api` and `scorer` are two services:

- **Separate processes and entry points:** [`src/api/main.ts`](../src/api/main.ts) and [`src/scorer/main.ts`](../src/scorer/main.ts). Each has its own port, its own systemd unit and its own log group ([`infra/deploy.sh`](../infra/deploy.sh)), and each can be stopped or restarted without the other (`systemctl restart sentinel-scorer`). The deploy script builds both from one commit.
- **Communication only through the queue:** neither service imports the other's code (rule 3 in [`scripts/check-boundaries.mjs`](../scripts/check-boundaries.mjs)). The shared code is limited to the message contract, its validator and the port interfaces ([`src/shared/`](../src/shared/)).
- **Single data owner:** only the scorer has a DynamoDB adapter, reads decisions (`GET /decisions/:id`) and runs imports. The `api` module wires only a queue publisher ([`src/api/api.module.ts`](../src/api/api.module.ts)).
- **Limits:**
  - Both services run on one EC2 instance and share one instance role. The `api` process could technically call DynamoDB, although its code never does.
  - Per-service roles and hosts are a listed trade-off (section 7), not something that was built.

### 3.4 Cloud-native, twelve-factor (Implemented, Deployed; partial)

| Factor | How it is met |
| --- | --- |
| Config in the environment | [`src/shared/config/app-config.ts`](../src/shared/config/app-config.ts) reads everything from environment variables. In AWS, it then takes thresholds from SSM Parameter Store and the API key from Secrets Manager ([`src/adapters/aws/remote-config.ts`](../src/adapters/aws/remote-config.ts)). |
| Backing services as attached resources | Queue, store, alerts and object storage sit behind ports. `ADAPTERS=local` or `ADAPTERS=aws` switches them without code changes ([`src/scorer/scorer.module.ts`](../src/scorer/scorer.module.ts)). |
| Stateless processes | Services keep no state that matters between requests. Decisions live in DynamoDB, and the local in-memory store is for development only. |
| Logs as event streams | JSON logs to stdout ([`src/shared/logging/logger.ts`](../src/shared/logging/logger.ts)). systemd writes them to files that the CloudWatch agent ships to CloudWatch Logs. |
| Disposability | Graceful shutdown: the consumer stops polling and waits for in-flight messages, and the pool is destroyed (`enableShutdownHooks`, `onApplicationShutdown`). |
| Build, release, run | `npm ci` and `npm run build`, then systemd runs `dist/`. A deploy pins a Git tag or SHA, and `/health` reports the running commit. |
| Health | Liveness (`/health`) and readiness (`/health/ready`) on both services ([`src/shared/health/health.controller.ts`](../src/shared/health/health.controller.ts)). A heartbeat metric with an alarm covers both services ([`src/probe/main.ts`](../src/probe/main.ts)). |
| Infrastructure as code | Every AWS resource is in [`infra/template.yaml`](../infra/template.yaml). |

Not built, so the claim is labelled partial: containers, autoscaling, a load balancer, multiple instances or Availability Zones, and TLS. Section 6 explains how each would be added.

### 3.5 Additional: hexagonal architecture, ports and adapters (Implemented)

The application depends on interfaces ([`src/shared/ports/index.ts`](../src/shared/ports/index.ts)), never on AWS directly. Each port has two adapters:

| Port | Local adapter | AWS adapter |
| --- | --- | --- |
| QueuePublisher / QueueConsumer | [`http-queue-publisher.ts`](../src/adapters/local/http-queue-publisher.ts) / [`memory-queue.ts`](../src/adapters/local/memory-queue.ts) | [`sqs-queue.ts`](../src/adapters/aws/sqs-queue.ts) |
| DecisionStore | [`memory-decision-store.ts`](../src/adapters/local/memory-decision-store.ts) | [`dynamo-decision-store.ts`](../src/adapters/aws/dynamo-decision-store.ts) |
| AlertPublisher | [`log-alert-publisher.ts`](../src/adapters/local/log-alert-publisher.ts) | [`sns-alert-publisher.ts`](../src/adapters/aws/sns-alert-publisher.ts) |
| ObjectStore | [`fs-object-store.ts`](../src/adapters/local/fs-object-store.ts) | [`s3-object-store.ts`](../src/adapters/aws/s3-object-store.ts) |

This is what lets the whole system run, be tested and be benchmarked locally with no AWS account. The AWS adapters are tested against mocked SDK clients ([`test/aws-adapters.test.ts`](../test/aws-adapters.test.ts)). They are exercised against real AWS only on the deployed stack, by [`scripts/smoke-aws.mjs`](../scripts/smoke-aws.mjs).

The local queue is not a faithful copy of SQS: it has no visibility timeout, no redelivery and no dead-letter queue ([`memory-queue.ts`](../src/adapters/local/memory-queue.ts)).

## 4. Communication flow

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant A as api
  participant Q as SQS queue
  participant S as scorer (main thread)
  participant W as worker thread
  participant D as DynamoDB
  participant N as SNS
  C->>A: POST /transactions (x-api-key, x-correlation-id)
  A->>A: validate body (shared contract)
  A->>Q: SendMessage TransactionSubmitted (correlationId attribute)
  A-->>C: 202 queued, correlationId
  S->>Q: ReceiveMessage (long poll 20 s, up to free slots)
  Q-->>S: message
  S->>W: score(transaction) via piscina
  W-->>S: score, verdict, reasons
  S->>D: PutItem if attribute_not_exists(pk)
  alt new decision and verdict = block
    S->>N: Publish alert (capped per minute)
  end
  S->>Q: DeleteMessage (ack)
  C->>S: GET /decisions/{id}
  S->>D: GetItem
  S-->>C: decision
```

The correlation id is taken from the `x-correlation-id` header, or generated, at the `api` ([`request-logging.middleware.ts`](../src/shared/http/request-logging.middleware.ts)). It travels in the event and is stored with the decision, so one id links the log lines of both services.

## 5. Data storage

| Data | Store | Key | Owner | Why this store |
| --- | --- | --- | --- | --- |
| Decisions | DynamoDB `DecisionsTable` | `pk = TXN#<transactionId>` | scorer | Key-value access by transaction id, with conditional writes for idempotency. On-demand billing costs nothing when idle. |
| Import reports | same table | `pk = IMPORT#<importId>` | scorer | Same access pattern, so one table (single-table design) is enough. |
| Historical CSV files | S3 `ImportsBucket` | `imports/<name>.csv` | scorer reads | Large files are streamed, never loaded whole. All public access is blocked and server-side encryption is on. |
| In-flight events | SQS queue, 4-day retention | - | api writes, scorer reads | Decouples the services and buffers bursts. |
| Poison messages | SQS dead-letter queue, 14 days | - | operators | Failed messages are kept for inspection. |
| Thresholds | SSM Parameter Store (String) | generated name | config | Non-secret configuration that can change without a deploy (restart needed). |
| API key | Secrets Manager | generated | config | A real secret, generated by AWS and never in the repo or user data. |

Real card numbers never enter the system. `cardRef` is an opaque reference.

## 6. Scalability

What is **implemented** in this slice:

- **CPU work off the event loop.** Scoring runs in a `worker_threads` pool sized to the cores (`availableParallelism() - 1`). The measured effect on throughput and on event-loop responsiveness is in [performance.md](performance.md).
- **Backpressure:**
  - The consumer never holds more messages than the pool can run (`CONSUMER_CONCURRENCY`, which defaults to the pool size).
  - The import is a stream pipeline whose memory stays flat as the file grows ([performance.md](performance.md)).
- **Horizontal scale of consumers.** SQS supports competing consumers. Running more scorer processes or instances on the same queue adds throughput without code changes, because decisions are idempotent. Not tested here beyond one process.
- **Elastic, pay-per-request storage.** DynamoDB is on demand, and S3 has no capacity limit.

What is **proposed** (not built):

| Need | Proposal |
| --- | --- |
| More scoring capacity | An EC2 Auto Scaling group, or ECS services, for the scorer, scaled on the SQS metric `ApproximateNumberOfMessagesVisible` per instance |
| api availability | Several api instances behind an Application Load Balancer, using the `/health/ready` endpoint as the target group health check |
| Isolation | One IAM role per service, and separate hosts or tasks |
| TLS | ACM certificate on the load balancer |
| Large imports | Run the import as an asynchronous job: the S3 event notification puts a message on a queue for a worker |

## 7. Key trade-offs

| Decision | Benefit | Cost or risk | Alternative considered |
| --- | --- | --- | --- |
| Asynchronous API (`202`, decision read later) | The api stays fast and independent of scoring time, and bursts are absorbed by the queue | The client must poll for the result; there is no synchronous approve/decline | Synchronous scoring in the api: simpler, but it couples the api's latency to scoring |
| One EC2 instance for both services | Lowest cost and the simplest deploy without containers | Single point of failure; shared role; no independent scaling | Two instances, ECS or Lambda: more isolation, more cost and set-up |
| Shared instance role | One role to manage | Least privilege holds per instance, not per service | One role per service on separate hosts |
| piscina pool (a library) instead of a hand-written pool | Fewer concurrency bugs; it is built on `worker_threads` | An extra dependency | A hand-written pool, about 80 lines |
| Rules plus a synthetic model | Deterministic, explainable, testable | No real fraud accuracy | A trained model served by a model endpoint (see [solution-design.md](solution-design.md)) |
| At-least-once delivery with idempotent writes | No lost events and no duplicate decisions | A failed alert after a stored decision is not retried | A transactional outbox: stronger, more parts |
| Rules-only scoring for bulk replay | The replay is I/O-bound and fast | A replay cannot produce `block`, because rules alone reach at most 60 | Running the model for each replayed row through the pool |
| Single DynamoDB table | One resource and one access pattern | Mixed item types in one table | Separate tables per item type |

## 8. Deployment view (Deployed)

```mermaid
flowchart TB
  you([Your IP /32]) -->|3000, 3001| sg
  subgraph aws["AWS account, one region, default VPC"]
    subgraph ec2["EC2 t3.small, Amazon Linux 2023 (instance role)"]
      sg{{Security group}}
      apiu[sentinel-api.service]
      scu[sentinel-scorer.service + worker thread]
      prb[sentinel-probe.service]
      cwa[CloudWatch agent]
    end
    sqs[(SQS + DLQ)]
    ddb[(DynamoDB)]
    s3[(S3)]
    sns[(SNS alerts)]
    ops[(SNS ops)]
    ssm[(SSM parameter)]
    sm[(Secrets Manager)]
    logs[(CloudWatch Logs)]
    alarm[[CloudWatch alarm HealthyServices]]
  end
  sg --> apiu
  sg --> scu
  apiu --> sqs --> scu
  scu --> ddb
  scu --> s3
  scu --> sns
  apiu & scu --> ssm & sm
  prb -->|PutMetricData| alarm --> ops
  cwa --> logs
```

Every box is a resource in [`infra/template.yaml`](../infra/template.yaml). The systemd units and the CloudWatch agent configuration are written by [`infra/deploy.sh`](../infra/deploy.sh). The services and the runbook are described in [aws.md](aws.md).
