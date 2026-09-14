import { IndustryBreakdown } from '@/lib/api';

function formatCurrency(amount: number): string {
  if (amount >= 1000000) return `$${(amount / 1000000).toFixed(1)}M`;
  if (amount >= 1000) return `$${(amount / 1000).toFixed(0)}K`;
  return `$${amount.toFixed(0)}`;
}

export function IndustryBreakdownChart({ industries }: { industries: IndustryBreakdown[] }) {
  if (industries.length === 0) {
    return (
      <div className="card">
        <h3 className="text-lg font-semibold mb-4">Industry Breakdown</h3>
        <p className="text-gray-500 text-center py-4">No industry data available yet.</p>
      </div>
    );
  }

  const maxAmount = industries[0]?.totalAmount || 1;

  return (
    <div className="card">
      <h3 className="text-lg font-semibold mb-4">Top Industries</h3>
      <div className="space-y-3">
        {industries.map((industry) => {
          const barWidth = (industry.totalAmount / maxAmount) * 100;
          return (
            <div key={industry.industryCode}>
              <div className="flex justify-between text-sm mb-1">
                <span className="font-medium truncate mr-2">{industry.industryName}</span>
                <span className="text-gray-600 whitespace-nowrap">
                  {formatCurrency(industry.totalAmount)} ({industry.percentage}%)
                </span>
              </div>
              <div className="h-2 bg-gray-200 rounded-full overflow-hidden">
                <div
                  className="h-full bg-primary-500 rounded-full"
                  style={{ width: `${barWidth}%` }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
