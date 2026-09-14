import Link from 'next/link';
import { getPartyAlignmentRanking, getAttendanceRanking, RankedMember } from '@/lib/api';

export const metadata = {
  title: 'Rankings | Democracy Watch',
  description: 'See how members of Congress rank on accountability metrics',
};

function RankingTable({ members, scoreLabel }: { members: RankedMember[]; scoreLabel: string }) {
  if (members.length === 0) {
    return (
      <p className="text-gray-500 text-center py-4">
        No ranking data available yet. Data is calculated from voting records.
      </p>
    );
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-gray-200">
            <th className="text-left py-2 px-2 w-12">#</th>
            <th className="text-left py-2 px-2">Member</th>
            <th className="text-left py-2 px-2 hidden sm:table-cell">State</th>
            <th className="text-left py-2 px-2 hidden md:table-cell">Chamber</th>
            <th className="text-right py-2 px-2">{scoreLabel}</th>
          </tr>
        </thead>
        <tbody>
          {members.map((member) => {
            const partyColor =
              member.party === 'Republican'
                ? 'text-red-600'
                : member.party === 'Democrat'
                  ? 'text-blue-600'
                  : 'text-gray-600';
            return (
              <tr key={member.id} className="border-b border-gray-100 hover:bg-gray-50">
                <td className="py-2 px-2 text-gray-500">{member.rank}</td>
                <td className="py-2 px-2">
                  <Link
                    href={`/members/${member.bioguideId}`}
                    className="font-medium hover:text-primary-600"
                  >
                    {member.fullName}
                  </Link>
                  <span className={`ml-2 text-xs ${partyColor}`}>
                    ({member.party[0]})
                  </span>
                </td>
                <td className="py-2 px-2 hidden sm:table-cell text-gray-600">
                  {member.stateCode}{member.district ? `-${member.district}` : ''}
                </td>
                <td className="py-2 px-2 hidden md:table-cell text-gray-600 capitalize">
                  {member.chamber}
                </td>
                <td className="py-2 px-2 text-right font-mono">
                  {member.score.toFixed(1)}%
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default async function RankingsPage() {
  let partyAlignmentData: RankedMember[] = [];
  let attendanceData: RankedMember[] = [];

  try {
    const [partyRes, attendanceRes] = await Promise.all([
      getPartyAlignmentRanking({ limit: 10 }),
      getAttendanceRanking({ limit: 10 }),
    ]);
    partyAlignmentData = partyRes.data.rankings;
    attendanceData = attendanceRes.data.rankings;
  } catch {
    // Graceful degradation - show empty rankings
  }

  return (
    <div className="container mx-auto px-4 py-12">
      <div className="mb-6">
        <Link href="/" className="text-primary-600 hover:underline">
          &larr; Back to Home
        </Link>
      </div>

      <h1 className="text-3xl font-bold mb-4">Congressional Rankings</h1>
      <p className="text-gray-600 mb-8 max-w-2xl">
        Track how members of Congress rank on key accountability metrics including
        party alignment, promise fulfillment, and voting patterns.
      </p>

      <div className="grid md:grid-cols-2 gap-6">
        <div className="card">
          <h2 className="text-xl font-semibold mb-2">Party Alignment</h2>
          <p className="text-gray-600 mb-4 text-sm">
            How often members vote with their party majority.
          </p>
          <RankingTable members={partyAlignmentData} scoreLabel="Alignment" />
          {partyAlignmentData.length > 0 && (
            <div className="mt-4 text-center">
              <Link
                href="/rankings/party-alignment"
                className="text-primary-600 hover:underline text-sm"
              >
                View full rankings
              </Link>
            </div>
          )}
        </div>

        <div className="card">
          <h2 className="text-xl font-semibold mb-2">Attendance</h2>
          <p className="text-gray-600 mb-4 text-sm">
            Voting participation rate across Congress.
          </p>
          <RankingTable members={attendanceData} scoreLabel="Attendance" />
          {attendanceData.length > 0 && (
            <div className="mt-4 text-center">
              <Link
                href="/rankings/attendance"
                className="text-primary-600 hover:underline text-sm"
              >
                View full rankings
              </Link>
            </div>
          )}
        </div>

        <div className="card bg-gray-50">
          <h2 className="text-xl font-semibold mb-3">Funding Influence</h2>
          <p className="text-gray-600 mb-4">
            Analyze correlations between donations and voting patterns.
          </p>
          <div className="text-center py-8 text-gray-400 border border-dashed border-gray-300 rounded-lg">
            Coming in Phase 3
          </div>
        </div>

        <div className="card bg-gray-50">
          <h2 className="text-xl font-semibold mb-3">Promise Tracking</h2>
          <p className="text-gray-600 mb-4">
            Compare campaign promises to actual voting records.
          </p>
          <div className="text-center py-8 text-gray-400 border border-dashed border-gray-300 rounded-lg">
            Coming in Phase 3
          </div>
        </div>
      </div>
    </div>
  );
}
