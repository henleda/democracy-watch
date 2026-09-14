import { TopDonor } from '@/lib/api';

function formatCurrency(amount: number): string {
  return `$${amount.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
}

export function TopDonorsTable({ donors }: { donors: TopDonor[] }) {
  if (donors.length === 0) {
    return (
      <div className="card">
        <h3 className="text-lg font-semibold mb-4">Top Donors</h3>
        <p className="text-gray-500 text-center py-4">No donor data available yet.</p>
      </div>
    );
  }

  return (
    <div className="card">
      <h3 className="text-lg font-semibold mb-4">Top Donors</h3>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200">
              <th className="text-left py-2 px-2">Donor</th>
              <th className="text-left py-2 px-2 hidden sm:table-cell">Industry</th>
              <th className="text-right py-2 px-2">Amount</th>
              <th className="text-right py-2 px-2 hidden md:table-cell">Count</th>
            </tr>
          </thead>
          <tbody>
            {donors.map((donor, i) => (
              <tr key={i} className="border-b border-gray-100">
                <td className="py-2 px-2 font-medium">{donor.contributorName}</td>
                <td className="py-2 px-2 text-gray-600 hidden sm:table-cell">
                  {donor.industryName && (
                    <span className="inline-block px-2 py-0.5 bg-gray-100 rounded text-xs">
                      {donor.industryName}
                    </span>
                  )}
                </td>
                <td className="py-2 px-2 text-right font-mono">
                  {formatCurrency(donor.totalAmount)}
                </td>
                <td className="py-2 px-2 text-right text-gray-600 hidden md:table-cell">
                  {donor.contributionCount}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
