import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parse, type Tags } from 'yaml';

/**
 * Static checks of infra/template.yaml, run locally with no AWS access.
 * They catch the template mistakes that otherwise only show up as a failed
 * stack in the console: dangling references, unexpected IAM permissions,
 * and user-data variables that deploy.sh needs but the template does not set.
 */

const root = join(__dirname, '..', '..');
const read = (file: string) => readFileSync(join(root, file), 'utf8');

const cfnTags: Tags = [
  { tag: '!Ref', resolve: (value: string) => ({ Ref: value }) },
  { tag: '!GetAtt', resolve: (value: string) => ({ 'Fn::GetAtt': value.split('.') }) },
  { tag: '!Sub', resolve: (value: string) => ({ 'Fn::Sub': value }) },
];

type Json = Record<string, unknown>;
const template = parse(read('infra/template.yaml'), { customTags: cfnTags }) as {
  Parameters: Json;
  Resources: Record<string, { Type: string; Properties: Json }>;
  Outputs: Record<string, { Value: unknown }>;
};

const resources = template.Resources;
const parameters = Object.keys(template.Parameters);
const pseudo = ['AWS::Region', 'AWS::AccountId', 'AWS::StackName', 'AWS::Partition'];

function collectRefs(node: unknown, refs: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((n) => collectRefs(n, refs));
  else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key === 'Ref' && typeof value === 'string') refs.push(value);
      else if (key === 'Fn::GetAtt' && Array.isArray(value)) refs.push(String(value[0]));
      else if (key === 'Fn::Sub' && typeof value === 'string') {
        for (const m of value.matchAll(/\$\{([^}!]+)\}/g)) refs.push(m[1].split('.')[0]);
      } else collectRefs(value, refs);
    }
  }
  return refs;
}

describe('CloudFormation template', () => {
  it('every Ref, GetAtt and Sub variable points at a resource, parameter or pseudo parameter', () => {
    const known = new Set([...Object.keys(resources), ...parameters, ...pseudo]);
    const dangling = collectRefs(template).filter((r) => !known.has(r));
    assert.deepEqual(dangling, []);
  });

  it('creates the AWS services the application calls', () => {
    const types = Object.values(resources).map((r) => r.Type);
    for (const type of [
      'AWS::SQS::Queue',
      'AWS::SNS::Topic',
      'AWS::DynamoDB::Table',
      'AWS::S3::Bucket',
      'AWS::SSM::Parameter',
      'AWS::SecretsManager::Secret',
      'AWS::Logs::LogGroup',
      'AWS::CloudWatch::Alarm',
      'AWS::EC2::Instance',
      'AWS::IAM::Role',
    ]) {
      assert.ok(types.includes(type), `missing ${type}`);
    }
  });

  it('the queue has long polling and a dead-letter queue after 3 receives', () => {
    const q = resources.TransactionsQueue.Properties as Json & { RedrivePolicy: Json };
    assert.equal(q.ReceiveMessageWaitTimeSeconds, 20);
    assert.equal(q.RedrivePolicy.maxReceiveCount, 3);
  });

  it('the instance role grants exactly the expected actions', () => {
    const policies = resources.InstanceRole.Properties.Policies as Array<{ PolicyDocument: { Statement: Array<Json> } }>;
    const statements = policies[0].PolicyDocument.Statement;
    const actions = statements.flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action])).sort();
    assert.deepEqual(actions, [
      'cloudwatch:PutMetricData',
      'dynamodb:DescribeTable',
      'dynamodb:GetItem',
      'dynamodb:PutItem',
      'logs:CreateLogStream',
      'logs:DescribeLogGroups',
      'logs:DescribeLogStreams',
      'logs:PutLogEvents',
      's3:GetObject',
      's3:PutObject',
      'secretsmanager:GetSecretValue',
      'sns:Publish',
      'sqs:DeleteMessage',
      'sqs:GetQueueAttributes',
      'sqs:ReceiveMessage',
      'sqs:SendMessage',
      'ssm:GetParameter',
    ]);
    assert.ok(!actions.some((a) => String(a).endsWith('*')), 'no wildcard actions');
  });

  it('only the two documented statements use Resource "*", and PutMetricData is limited by namespace', () => {
    const policies = resources.InstanceRole.Properties.Policies as Array<{ PolicyDocument: { Statement: Array<Json> } }>;
    const star = policies[0].PolicyDocument.Statement.filter((s) => s.Resource === '*').map((s) => s.Sid);
    assert.deepEqual(star.sort(), ['HeartbeatMetric', 'LogsDescribeGroups']);
    const metric = policies[0].PolicyDocument.Statement.find((s) => s.Sid === 'HeartbeatMetric') as Json & { Condition: Json };
    assert.deepEqual(metric.Condition, { StringEquals: { 'cloudwatch:namespace': 'SentinelLite' } });
  });

  it('the bucket blocks all public access and the security group is limited to AllowedCidr', () => {
    const block = resources.ImportsBucket.Properties.PublicAccessBlockConfiguration as Json;
    assert.deepEqual(Object.values(block), [true, true, true, true]);
    const ingress = resources.InstanceSecurityGroup.Properties.SecurityGroupIngress as Array<Json>;
    assert.deepEqual(ingress.map((r) => r.FromPort), [3000, 3001]);
    for (const rule of ingress) assert.deepEqual(rule.CidrIp, { Ref: 'AllowedCidr' });
  });

  it('the health alarm treats missing heartbeats as breaching and notifies the ops topic', () => {
    const alarm = resources.HealthAlarm.Properties;
    assert.equal(alarm.TreatMissingData, 'breaching');
    assert.equal(alarm.MetricName, 'HealthyServices');
    assert.equal(alarm.Namespace, 'SentinelLite');
    assert.deepEqual(alarm.AlarmActions, [{ Ref: 'OpsTopic' }]);
  });

  it('the API key is generated by Secrets Manager, and no secret value appears in the template', () => {
    const secret = resources.ApiKeySecret.Properties as Json & { GenerateSecretString: Json };
    assert.ok(secret.GenerateSecretString);
    assert.equal(secret.SecretString, undefined);
    assert.equal(resources.ConfigParameter.Properties.Type, 'String');
  });

  it('the user data env file sets every variable deploy.sh and the services read', () => {
    const userData = JSON.stringify(resources.AppInstance.Properties.UserData);
    const setInUserData = new Set([...userData.matchAll(/\\n\s*([A-Z_]+)=/g)].map((m) => m[1]));
    const deployScript = read('infra/deploy.sh');
    const usedByDeploy = [...deployScript.matchAll(/\$\{?([A-Z][A-Z_]+)\}?/g)]
      .map((m) => m[1])
      .filter((v) => !['HOME', 'PATH', 'APP_DIR', 'ENV_FILE', 'LOG_DIR', 'CW_CONFIG', 'NODE_BIN', 'NPM_BIN', 'TARGET_REF', 'SAMPLE'].includes(v));
    const missing = [...new Set(usedByDeploy)].filter((v) => !setInUserData.has(v));
    assert.deepEqual(missing, []);
    for (const v of ['ADAPTERS', 'AWS_REGION', 'QUEUE_URL', 'ALERT_TOPIC_ARN', 'TABLE_NAME', 'BUCKET_NAME', 'CONFIG_PARAMETER_NAME', 'API_KEY_SECRET_ARN', 'STACK_NAME']) {
      assert.ok(setInUserData.has(v), `user data does not set ${v}`);
    }
  });

  it('shell scripts use LF line endings', () => {
    for (const file of ['infra/deploy.sh']) assert.ok(!read(file).includes('\r\n'), `${file} has CRLF line endings`);
  });

  it('stays under the 51,200-byte limit for direct console upload', () => {
    assert.ok(Buffer.byteLength(read('infra/template.yaml')) < 51_200);
  });

  it('exposes the outputs the runbook and the smoke script use', () => {
    for (const name of ['ApiUrl', 'ScorerUrl', 'InstanceId', 'ApiKeySecretArn', 'HealthAlarmName', 'ImportsBucketName']) {
      assert.ok(template.Outputs[name], `missing output ${name}`);
    }
  });
});
