interface DeviationScoreProps {
  score: number | null;
  promisesTracked: number;
  alignedCount: number;
  deviatedCount: number;
}

export function DeviationScoreCard({ score, promisesTracked, alignedCount, deviatedCount }: DeviationScoreProps) {
  if (score === null || promisesTracked === 0) {
    return (
      <div className="card bg-gray-50">
        <h3 className="text-lg font-semibold mb-2">Deviation Score</h3>
        <p className="text-gray-500 text-sm">
          Not enough data to calculate a deviation score yet.
        </p>
      </div>
    );
  }

  const scorePercent = ((1 - Math.abs(score)) * 100).toFixed(0);
  const scoreColor = score <= 0.3 ? 'text-green-600' : score <= 0.6 ? 'text-yellow-600' : 'text-red-600';

  return (
    <div className="card">
      <h3 className="text-lg font-semibold mb-4">Deviation Score</h3>
      <div className="text-center mb-4">
        <p className={`text-4xl font-bold ${scoreColor}`}>{scorePercent}%</p>
        <p className="text-sm text-gray-500">Promise Alignment</p>
      </div>
      <div className="grid grid-cols-3 gap-2 text-center text-sm">
        <div>
          <p className="font-semibold">{promisesTracked}</p>
          <p className="text-gray-500">Tracked</p>
        </div>
        <div>
          <p className="font-semibold text-green-600">{alignedCount}</p>
          <p className="text-gray-500">Aligned</p>
        </div>
        <div>
          <p className="font-semibold text-red-600">{deviatedCount}</p>
          <p className="text-gray-500">Deviated</p>
        </div>
      </div>
    </div>
  );
}
