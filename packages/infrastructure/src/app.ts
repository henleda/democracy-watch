#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CostStack } from './stacks/cost-stack';
import { DataStack } from './stacks/data-stack';

const env = { account: '113938649684', region: 'us-east-1' };
const app = new cdk.App();
new DataStack(app, 'DemocracyWatch-Data', {
  env,
  adminCidr: app.node.tryGetContext('adminCidr'),
  description: 'democracy.watch: RDS Postgres for Cloudflare Workers via Hyperdrive',
});
new CostStack(app, 'DemocracyWatch-Cost', {
  env,
  monthlyLimitUsd: 100,
  description: 'democracy.watch: monthly cost budget and alerts',
});
cdk.Tags.of(app).add('project', 'democracy-watch');
