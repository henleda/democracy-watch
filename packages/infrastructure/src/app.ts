#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DataStack } from './stacks/data-stack';

const app = new cdk.App();
new DataStack(app, 'DemocracyWatch-Data', {
  env: { account: '113938649684', region: 'us-east-1' },
  adminCidr: app.node.tryGetContext('adminCidr'),
  description: 'democracy.watch: RDS Postgres for Cloudflare Workers via Hyperdrive',
});
cdk.Tags.of(app).add('project', 'democracy-watch');
