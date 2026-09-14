import { FinanceSummary } from '@/lib/api';

function formatCurrency(amount: number): string {
  if (amount >= 1000000) {
    return `$${(amount / 1000000).toFixed(1)}M`;
  }
  if (amount >= 1000) {
    return `$${(amount / 1000).toFixed(0)}K`;
  }
  return `$${amount.toFixed(0)}`;
}

export function FundingSummaryCard({ summary }: { summary: FinanceSummary }) {
  const individualPct = summary.totalRaised > 0
    ? ((summary.individualTotal / summary.totalRaised) * 100).toFixed(0)
    : '0';
  const pacPct = summary.totalRaised > 0
    ? ((summary.pacTotal / summary.totalRaised) * 100).toFixed(0)
    : '0';

  return (
    <div className="card">
      <h3 className="text-lg font-semibold mb-4">Funding Overview ({summary.cycle} Cycle)</h3>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
        <div>
          <p className="text-sm text-gray-500">Total Raised</p>
          <p className="text-2xl font-bold text-primary-600">{formatCurrency(summary.totalRaised)}</p>
        </div>
        <div>
          <p className="text-sm text-gray-500">Contributions</p>
          <p className="text-2xl font-bold">{summary.contributionCount.toLocaleString()}</p>
        </div>
        <div>
          <p className="text-sm text-gray-500">Unique Donors</p>
          <p className="text-2xl font-bold">{summary.uniqueDonors.toLocaleString()}</p>
        </div>
        <div>
          <p className="text-sm text-gray-500">Top Industry</p>
          <p className="text-lg font-semibold">{summary.topIndustryName || 'N/A'}</p>
        </div>
      </div>

      {/* Funding source bar */}
      <div>
        <p className="text-sm text-gray-500 mb-2">Funding Sources</p>
        <div className="flex h-4 rounded-full overflow-hidden bg-gray-200">
          <div
            className="bg-blue-500"
            style={{ width: `${individualPct}%` }}
            title={`Individual: ${formatCurrency(summary.individualTotal)} (${individualPct}%)`}
          />
          <div
            className="bg-purple-500"
            style={{ width: `${pacPct}%` }}
            title={`PAC: ${formatCurrency(summary.pacTotal)} (${pacPct}%)`}
          />
        </div>
        <div className="flex justify-between text-xs text-gray-500 mt-1">
          <span>Individual ({individualPct}%)</span>
          <span>PAC ({pacPct}%)</span>
        </div>
      </div>
    </div>
  );
}
