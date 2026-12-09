import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { CLOUDFLARE_IPV4_CIDRS } from '../cloudflare-ips';

export interface DataStackProps extends cdk.StackProps {
  /** Operator /32 for running migrations from a laptop. Omit it and only Cloudflare can connect. */
  readonly adminCidr?: string;
}

/**
 * The whole AWS footprint: one small RDS Postgres that Cloudflare Workers reach through Hyperdrive.
 *
 * Public subnets and no NAT gateway, on purpose: NAT plus VPC endpoints were about half of the old $300/month bill
 * while the app served four cents of traffic. The instance is publicly addressable but its security group admits
 * only Cloudflare's published ranges (Hyperdrive's egress) and, optionally, one operator /32, and TLS is forced.
 */
export class DataStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.40.0.0/16'),
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });

    const sg = new ec2.SecurityGroup(this, 'PostgresSg', {
      vpc,
      description: 'Postgres: Cloudflare Hyperdrive and the operator only',
      allowAllOutbound: false,
    });
    for (const cidr of CLOUDFLARE_IPV4_CIDRS) {
      sg.addIngressRule(ec2.Peer.ipv4(cidr), ec2.Port.tcp(5432), `Cloudflare ${cidr}`);
    }
    if (props.adminCidr) {
      // One address only. A typo such as 0.0.0.0/0 would otherwise open 5432 to the whole internet.
      if (!/^(\d{1,3})(\.\d{1,3}){3}\/32$/.test(props.adminCidr)) {
        throw new Error(`adminCidr must be a single IPv4 address as a /32, got '${props.adminCidr}'`);
      }
      sg.addIngressRule(ec2.Peer.ipv4(props.adminCidr), ec2.Port.tcp(5432), 'Operator');
    }

    const engine = rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_17 });
    const parameterGroup = new rds.ParameterGroup(this, 'Params', {
      engine,
      parameters: { 'rds.force_ssl': '1', log_statement: 'ddl', log_min_duration_statement: '1000' },
    });

    const db = new rds.DatabaseInstance(this, 'Postgres', {
      // A fixed name makes CloudFormation refuse any change that would replace the instance, instead of quietly
      // creating a new, empty database and orphaning the real one. It can only be set before the first deploy.
      instanceIdentifier: 'democracy-watch',
      engine,
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.BURSTABLE4_GRAVITON, ec2.InstanceSize.MICRO),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      publiclyAccessible: true,
      securityGroups: [sg],
      databaseName: 'democracy_watch',
      credentials: rds.Credentials.fromGeneratedSecret('dw_admin'),
      parameterGroup,
      // Pinned so the CA that Hyperdrive verify-full checks against (Task 16) never changes underneath it.
      caCertificate: rds.CaCertificate.RDS_CA_RSA2048_G1,
      allocatedStorage: 20,
      maxAllocatedStorage: 100,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      multiAz: false,
      backupRetention: cdk.Duration.days(7),
      deleteAutomatedBackups: false,
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
      autoMinorVersionUpgrade: true,
    });

    // PubliclyAccessible is deliberate, and `cdk synth` warns about it (CloudFormation-Validate W9011): Hyperdrive
    // reaches the database over the internet. Exposure is bounded by the security group above (Cloudflare ranges plus
    // an optional operator /32), forced TLS, and the generated password.

    // The app login (dw_app, packages/database/src/roles/app-role.sql) that Hyperdrive uses. Generated here so the
    // plaintext never passes through a terminal or the repo; the role's password is set from it as a SCRAM verifier.
    // No punctuation so it is safe in a connection URL. Retained: the role outlives a stack delete via the snapshot.
    // Because the name is fixed, a fresh deploy after a stack delete fails until the old secret is imported or removed.
    const appSecret = new secretsmanager.Secret(this, 'AppSecret', {
      secretName: 'democracy-watch/dw_app',
      description: 'democracy.watch: dw_app login for Cloudflare Hyperdrive',
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'dw_app' }),
        generateStringKey: 'password',
        excludePunctuation: true,
        passwordLength: 40,
      },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    new cdk.CfnOutput(this, 'Endpoint', { value: db.dbInstanceEndpointAddress });
    new cdk.CfnOutput(this, 'AdminSecretArn', { value: db.secret!.secretArn });
    new cdk.CfnOutput(this, 'AppSecretArn', { value: appSecret.secretArn });
  }
}
