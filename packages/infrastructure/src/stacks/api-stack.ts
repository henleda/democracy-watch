import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { EnvironmentConfig } from '../config';

export interface ApiStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
  readonly vpc: ec2.IVpc;
  readonly lambdaSecurityGroup: ec2.ISecurityGroup;
  readonly databaseSecretArn: string;
  readonly ciceroApiKeySecret: secretsmanager.ISecret;
  readonly googleCivicApiKeySecret: secretsmanager.ISecret;
}

export class ApiStack extends cdk.Stack {
  public readonly api: apigateway.RestApi;
  public readonly membersHandler: lambda.Function;
  public readonly billsHandler: lambda.Function;
  public readonly statsHandler: lambda.Function;
  public readonly rankingsHandler: lambda.Function;
  public readonly financeHandler: lambda.Function;
  public readonly promisesHandler: lambda.Function;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);

    const { config, vpc, lambdaSecurityGroup, databaseSecretArn, ciceroApiKeySecret, googleCivicApiKeySecret } = props;

    // Lambda execution role with database access
    const lambdaRole = new iam.Role(this, 'ApiLambdaRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaVPCAccessExecutionRole'),
      ],
    });

    // Allow reading secrets (database and Cicero API key)
    lambdaRole.addToPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['secretsmanager:GetSecretValue'],
      resources: [databaseSecretArn, ciceroApiKeySecret.secretArn, googleCivicApiKeySecret.secretArn],
    }));

    // Members API Lambda handler
    this.membersHandler = new lambda.Function(this, 'MembersHandler', {
      functionName: `democracy-watch-members-${config.envName}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'members.handler',
      code: lambda.Code.fromAsset('../api/dist', {
        exclude: ['*.ts', '*.map'],
      }),
      memorySize: 512,
      timeout: cdk.Duration.seconds(30),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [lambdaSecurityGroup],
      role: lambdaRole,
      environment: {
        NODE_ENV: config.envName,
        DATABASE_SECRET_ARN: databaseSecretArn,
        CICERO_API_KEY_ARN: ciceroApiKeySecret.secretArn,
        GOOGLE_CIVIC_API_KEY_ARN: googleCivicApiKeySecret.secretArn,
      },
    });

    // Bills API Lambda handler
    this.billsHandler = new lambda.Function(this, 'BillsHandler', {
      functionName: `democracy-watch-bills-${config.envName}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'bills.handler',
      code: lambda.Code.fromAsset('../api/dist', {
        exclude: ['*.ts', '*.map'],
      }),
      memorySize: 512,
      timeout: cdk.Duration.seconds(30),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [lambdaSecurityGroup],
      role: lambdaRole,
      environment: {
        NODE_ENV: config.envName,
        DATABASE_SECRET_ARN: databaseSecretArn,
      },
    });

    // Stats API Lambda handler
    this.statsHandler = new lambda.Function(this, 'StatsHandler', {
      functionName: `democracy-watch-stats-${config.envName}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'stats.handler',
      code: lambda.Code.fromAsset('../api/dist', {
        exclude: ['*.ts', '*.map'],
      }),
      memorySize: 256,
      timeout: cdk.Duration.seconds(10),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [lambdaSecurityGroup],
      role: lambdaRole,
      environment: {
        NODE_ENV: config.envName,
        DATABASE_SECRET_ARN: databaseSecretArn,
      },
    });

    // Rankings API Lambda handler
    this.rankingsHandler = new lambda.Function(this, 'RankingsHandler', {
      functionName: `democracy-watch-rankings-${config.envName}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'rankings.handler',
      code: lambda.Code.fromAsset('../api/dist', {
        exclude: ['*.ts', '*.map'],
      }),
      memorySize: 512,
      timeout: cdk.Duration.seconds(30),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [lambdaSecurityGroup],
      role: lambdaRole,
      environment: {
        NODE_ENV: config.envName,
        DATABASE_SECRET_ARN: databaseSecretArn,
      },
    });

    // Finance API Lambda handler
    this.financeHandler = new lambda.Function(this, 'FinanceHandler', {
      functionName: `democracy-watch-finance-${config.envName}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'finance.handler',
      code: lambda.Code.fromAsset('../api/dist', {
        exclude: ['*.ts', '*.map'],
      }),
      memorySize: 512,
      timeout: cdk.Duration.seconds(30),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [lambdaSecurityGroup],
      role: lambdaRole,
      environment: {
        NODE_ENV: config.envName,
        DATABASE_SECRET_ARN: databaseSecretArn,
      },
    });

    // Promises API Lambda handler
    this.promisesHandler = new lambda.Function(this, 'PromisesHandler', {
      functionName: `democracy-watch-promises-${config.envName}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'promises.handler',
      code: lambda.Code.fromAsset('../api/dist', {
        exclude: ['*.ts', '*.map'],
      }),
      memorySize: 512,
      timeout: cdk.Duration.seconds(30),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [lambdaSecurityGroup],
      role: lambdaRole,
      environment: {
        NODE_ENV: config.envName,
        DATABASE_SECRET_ARN: databaseSecretArn,
      },
    });

    // REST API
    this.api = new apigateway.RestApi(this, 'DemocracyWatchApi', {
      restApiName: `democracy-watch-api-${config.envName}`,
      description: 'Democracy Watch REST API',
      deployOptions: {
        stageName: 'v1',
        throttlingBurstLimit: 100,
        throttlingRateLimit: 50,
      },
      defaultCorsPreflightOptions: {
        allowOrigins: [
          'https://democracy.watch',
          'https://dev.democracy.watch',
          'http://localhost:3000',
        ],
        allowMethods: ['GET', 'POST', 'OPTIONS'],
        allowHeaders: [
          'Content-Type',
          'Authorization',
          'X-Amz-Date',
          'X-Api-Key',
        ],
        allowCredentials: true,
      },
    });

    // Lambda integration
    const membersIntegration = new apigateway.LambdaIntegration(this.membersHandler, {
      requestTemplates: { 'application/json': '{ "statusCode": "200" }' },
    });

    // API Routes

    // GET /health - health check endpoint
    const health = this.api.root.addResource('health');
    health.addMethod('GET', membersIntegration);

    const members = this.api.root.addResource('members');

    // GET /members - list all members
    members.addMethod('GET', membersIntegration);

    // GET /members/{memberId} - get member by ID
    const memberById = members.addResource('{memberId}');
    memberById.addMethod('GET', membersIntegration);

    // GET /members/{memberId}/votes - get member's votes
    const memberVotes = memberById.addResource('votes');
    memberVotes.addMethod('GET', membersIntegration);

    // GET /members/by-zip/{zipCode} - get reps by zip
    const byZip = members.addResource('by-zip');
    const byZipCode = byZip.addResource('{zipCode}');
    byZipCode.addMethod('GET', membersIntegration);

    // GET /members/by-zip/{zipCode}/confirm - confirm district by address
    const byZipConfirm = byZipCode.addResource('confirm');
    byZipConfirm.addMethod('GET', membersIntegration);

    // Bills API routes
    const billsIntegration = new apigateway.LambdaIntegration(this.billsHandler, {
      requestTemplates: { 'application/json': '{ "statusCode": "200" }' },
    });

    const bills = this.api.root.addResource('bills');

    // GET /bills - list/search bills
    bills.addMethod('GET', billsIntegration);

    // GET /bills/{billId} - get bill by ID
    const billById = bills.addResource('{billId}');
    billById.addMethod('GET', billsIntegration);

    // Stats API routes
    const statsIntegration = new apigateway.LambdaIntegration(this.statsHandler, {
      requestTemplates: { 'application/json': '{ "statusCode": "200" }' },
    });

    // GET /stats - platform statistics
    const stats = this.api.root.addResource('stats');
    stats.addMethod('GET', statsIntegration);

    // Rankings API routes
    const rankingsIntegration = new apigateway.LambdaIntegration(this.rankingsHandler, {
      requestTemplates: { 'application/json': '{ "statusCode": "200" }' },
    });
    const rankings = this.api.root.addResource('rankings');
    rankings.addMethod('GET', rankingsIntegration);
    const partyAlignment = rankings.addResource('party-alignment');
    partyAlignment.addMethod('GET', rankingsIntegration);
    const attendance = rankings.addResource('attendance');
    attendance.addMethod('GET', rankingsIntegration);

    // Finance API routes
    const financeIntegration = new apigateway.LambdaIntegration(this.financeHandler, {
      requestTemplates: { 'application/json': '{ "statusCode": "200" }' },
    });
    const memberFinance = memberById.addResource('finance');
    memberFinance.addMethod('GET', financeIntegration);
    const memberFinanceIndustries = memberFinance.addResource('industries');
    memberFinanceIndustries.addMethod('GET', financeIntegration);
    const memberFinanceDonors = memberFinance.addResource('donors');
    memberFinanceDonors.addMethod('GET', financeIntegration);

    // Promises API routes
    const promisesIntegration = new apigateway.LambdaIntegration(this.promisesHandler, {
      requestTemplates: { 'application/json': '{ "statusCode": "200" }' },
    });

    const promises = this.api.root.addResource('promises');

    // POST /promises - create a new promise
    promises.addMethod('POST', promisesIntegration);

    // GET /promises/{promiseId} - get promise by ID
    const promiseById = promises.addResource('{promiseId}');
    promiseById.addMethod('GET', promisesIntegration);

    // GET /members/{memberId}/promises - list member's promises
    const memberPromises = memberById.addResource('promises');
    memberPromises.addMethod('GET', promisesIntegration);

    // Outputs
    new cdk.CfnOutput(this, 'ApiEndpoint', {
      value: this.api.url,
      exportName: `${config.envName}-ApiEndpoint`,
    });

    new cdk.CfnOutput(this, 'ApiId', {
      value: this.api.restApiId,
      exportName: `${config.envName}-ApiId`,
    });
  }
}
