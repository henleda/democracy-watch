import { Stack, type StackProps } from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/** SSM parameter (String) that holds the address budget alerts go to. Kept out of the repo on purpose. */
export const ALERT_EMAIL_PARAMETER = '/democracy-watch/alerts/email';

export const PROJECT_TAG = { key: 'project', value: 'democracy-watch' } as const;

export interface CostStackProps extends StackProps {
  /** Monthly limit in USD. */
  monthlyLimitUsd: number;
}

/**
 * A monthly cost budget for democracy.watch alone. The AWS account is shared with other projects, so the
 * budget counts only costs carrying the `project=democracy-watch` tag (applied to every resource in app.ts).
 *
 * The tag must also be activated as a cost allocation tag in Billing; until then this budget reads $0.
 * A few charges never carry resource tags (tax, some public-IPv4 and API-request lines), so it slightly
 * undercounts; the limit leaves ample headroom over the ~$18/month expected.
 */
export class CostStack extends Stack {
  constructor(scope: Construct, id: string, props: CostStackProps) {
    super(scope, id, props);

    const email = ssm.StringParameter.valueForStringParameter(this, ALERT_EMAIL_PARAMETER);
    const subscribers = [{ subscriptionType: 'EMAIL', address: email }];
    const alert = (notificationType: 'ACTUAL' | 'FORECASTED', threshold: number) => ({
      notification: { notificationType, comparisonOperator: 'GREATER_THAN', threshold, thresholdType: 'PERCENTAGE' },
      subscribers,
    });

    new budgets.CfnBudget(this, 'MonthlyBudget', {
      budget: {
        budgetName: 'democracy-watch-monthly',
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: props.monthlyLimitUsd, unit: 'USD' },
        costFilters: { TagKeyValue: [`user:${PROJECT_TAG.key}$${PROJECT_TAG.value}`] },
      },
      notificationsWithSubscribers: [alert('ACTUAL', 50), alert('ACTUAL', 80), alert('ACTUAL', 100), alert('FORECASTED', 100)],
    });
  }
}
