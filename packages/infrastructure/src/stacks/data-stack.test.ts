import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { CLOUDFLARE_IPV4_CIDRS } from '../cloudflare-ips';
import { DataStack } from './data-stack';

function synth(adminCidr?: string): Template {
  const app = new App();
  const stack = new DataStack(app, 'T', { env: { account: '111111111111', region: 'us-east-1' }, adminCidr });
  return Template.fromStack(stack);
}

function ingressRules(t: Template): Array<Record<string, unknown>> {
  const sgs = t.findResources('AWS::EC2::SecurityGroup');
  const inline = Object.values(sgs).flatMap((r: any) => r.Properties.SecurityGroupIngress ?? []);
  const standalone = Object.values(t.findResources('AWS::EC2::SecurityGroupIngress')).map((r: any) => r.Properties);
  return [...inline, ...standalone];
}

describe('DataStack', () => {
  it('runs Postgres 17, public, encrypted, deletion-protected, snapshot on delete', () => {
    synth().hasResource('AWS::RDS::DBInstance', {
      DeletionPolicy: 'Snapshot',
      Properties: Match.objectLike({
        Engine: 'postgres',
        EngineVersion: Match.stringLikeRegexp('^17'),
        PubliclyAccessible: true,
        StorageEncrypted: true,
        DeletionProtection: true,
        BackupRetentionPeriod: 7,
        DBInstanceClass: 'db.t4g.micro',
      }),
    });
  });

  it('forces TLS', () => {
    synth().hasResourceProperties('AWS::RDS::DBParameterGroup', {
      Parameters: Match.objectLike({ 'rds.force_ssl': '1' }),
    });
  });

  it('pins the server certificate CA that Task 16 verifies Hyperdrive against', () => {
    synth().hasResourceProperties('AWS::RDS::DBInstance', { CACertificateIdentifier: 'rds-ca-rsa2048-g1' });
  });

  it('has no NAT gateway (the line that was half the old bill)', () => {
    synth().resourceCountIs('AWS::EC2::NatGateway', 0);
  });

  it('admits only Cloudflare ranges on 5432, never the whole internet', () => {
    const ingress = ingressRules(synth());
    expect(ingress.map((r) => r.CidrIp).sort()).toEqual([...CLOUDFLARE_IPV4_CIDRS].sort());
    expect(ingress.every((r) => r.FromPort === 5432 && r.ToPort === 5432)).toBe(true);
    expect(ingress.some((r) => r.CidrIp === '0.0.0.0/0' || r.CidrIpv6 === '::/0')).toBe(false);
  });

  it('adds the operator /32 only when given', () => {
    expect(ingressRules(synth('203.0.113.7/32')).map((r) => r.CidrIp)).toContain('203.0.113.7/32');
    expect(ingressRules(synth()).map((r) => r.CidrIp)).not.toContain('203.0.113.7/32');
  });

  it('has a fixed instance identifier, so a replacing change fails instead of creating an empty database', () => {
    synth().hasResourceProperties('AWS::RDS::DBInstance', { DBInstanceIdentifier: 'democracy-watch' });
  });

  it('refuses an operator CIDR wider than a single address (a typo must not open 5432 to the internet)', () => {
    for (const bad of ['0.0.0.0/0', '203.0.113.0/24', '203.0.113.7', 'not-an-ip/32']) {
      expect(() => synth(bad), bad).toThrow(/adminCidr/);
    }
  });

  it('generates a retained dw_app secret (URL-safe) for Hyperdrive, separate from the admin secret', () => {
    const t = synth();
    t.hasResource('AWS::SecretsManager::Secret', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({
        Name: 'democracy-watch/dw_app',
        GenerateSecretString: Match.objectLike({
          SecretStringTemplate: JSON.stringify({ username: 'dw_app' }),
          GenerateStringKey: 'password',
          ExcludePunctuation: true,
          PasswordLength: 40,
        }),
      }),
    });
    expect(Object.keys(t.findResources('AWS::SecretsManager::Secret'))).toHaveLength(2);
    t.hasOutput('AppSecretArn', {});
  });
});
