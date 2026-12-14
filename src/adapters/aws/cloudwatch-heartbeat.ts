import { PutMetricDataCommand, type CloudWatchClient } from '@aws-sdk/client-cloudwatch';

/**
 * Publishes the number of healthy services as a CloudWatch custom metric.
 * The stack's alarm watches this metric and treats missing data as breaching,
 * so it fires both when a service is down and when the probe itself stops.
 */
export class CloudWatchHeartbeat {
  constructor(
    private readonly client: CloudWatchClient,
    private readonly namespace: string,
    private readonly stackName: string,
  ) {}

  async publish(healthyServices: number): Promise<void> {
    await this.client.send(
      new PutMetricDataCommand({
        Namespace: this.namespace,
        MetricData: [
          {
            MetricName: 'HealthyServices',
            Dimensions: [{ Name: 'StackName', Value: this.stackName }],
            Value: healthyServices,
            Unit: 'Count',
          },
        ],
      }),
    );
  }
}
