import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ALERT_EMAIL_PARAMETER, CostStack } from './cost-stack';

function synth(): Template {
  const app = new App();
  const stack = new CostStack(app, 'T', { env: { account: '111111111111', region: 'us-east-1' }, monthlyLimitUsd: 100 });
  return Template.fromStack(stack);
}

describe('CostStack', () => {
  it('budgets $100/month of democracy-watch-tagged cost only', () => {
    synth().hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({
        BudgetType: 'COST',
        TimeUnit: 'MONTHLY',
        BudgetLimit: { Amount: 100, Unit: 'USD' },
        CostFilters: { TagKeyValue: ['user:project$democracy-watch'] },
      }),
    });
  });

  it('alerts at 50/80/100% actual and 100% forecast', () => {
    const budget = Object.values(synth().findResources('AWS::Budgets::Budget'))[0] as any;
    const alerts = budget.Properties.NotificationsWithSubscribers.map(
      (n: any) => `${n.Notification.NotificationType}:${n.Notification.Threshold}:${n.Notification.ThresholdType}`,
    );
    expect(alerts.sort()).toEqual(['ACTUAL:100:PERCENTAGE', 'ACTUAL:50:PERCENTAGE', 'ACTUAL:80:PERCENTAGE', 'FORECASTED:100:PERCENTAGE']);
  });

  it('reads the alert address from SSM at deploy time, never from the template', () => {
    const t = synth();
    const params = t.toJSON().Parameters as Record<string, { Type: string; Default: string }>;
    const ssmParam = Object.entries(params).find(([, p]) => p.Default === ALERT_EMAIL_PARAMETER);
    expect(ssmParam?.[1].Type).toBe('AWS::SSM::Parameter::Value<String>');
    const budget = Object.values(t.findResources('AWS::Budgets::Budget'))[0] as any;
    for (const n of budget.Properties.NotificationsWithSubscribers) {
      expect(n.Subscribers).toEqual([{ SubscriptionType: 'EMAIL', Address: { Ref: ssmParam![0] } }]);
    }
    expect(JSON.stringify(t.toJSON())).not.toMatch(/@[a-z0-9-]+\.[a-z]/i);
  });
});
