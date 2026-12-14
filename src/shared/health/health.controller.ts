import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { READINESS_PROBE, type ReadinessProbe } from '../ports';
import { RUNTIME_INFO, type RuntimeInfo } from '../runtime/runtime-info';

/**
 * Two health endpoints, used by both services:
 *
 *  - GET /health        liveness. No calls to AWS, so a slow AWS API cannot
 *                       make a healthy process look dead. Reports which commit
 *                       is running, where, and which adapters are wired.
 *  - GET /health/ready  readiness. Checks the AWS resources the service needs;
 *                       503 if any is unreachable.
 */
@Controller('health')
export class HealthController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RUNTIME_INFO) private readonly runtime: RuntimeInfo,
    @Inject(READINESS_PROBE) private readonly readiness: ReadinessProbe,
  ) {}

  @Get()
  liveness() {
    return {
      status: 'ok',
      service: this.config.service,
      commit: this.runtime.commit,
      builtAt: this.runtime.builtAt,
      region: this.runtime.region,
      instanceId: this.runtime.instanceId,
      node: this.runtime.node,
      adapters: this.config.adapters,
      scoringMode: this.config.service === 'scorer' ? this.config.scoringMode : undefined,
      importMode: this.config.service === 'scorer' ? this.config.importMode : undefined,
      uptimeSec: Math.round(process.uptime()),
    };
  }

  @Get('ready')
  async ready() {
    const checks = await this.readiness.check();
    const allUp = Object.values(checks).every((s) => s === 'up');
    const body = { status: allUp ? 'ready' : 'not_ready', service: this.config.service, checks };
    if (!allUp) throw new ServiceUnavailableException(body);
    return body;
  }
}
