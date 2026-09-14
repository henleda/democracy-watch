interface PromiseData {
  id: string;
  text: string;
  sourceType?: string;
  sourceDate?: string;
  policyArea?: string;
  status: string;
}

const statusColors: Record<string, string> = {
  active: 'bg-blue-100 text-blue-800',
  fulfilled: 'bg-green-100 text-green-800',
  broken: 'bg-red-100 text-red-800',
  pending: 'bg-yellow-100 text-yellow-800',
};

export function PromiseCard({ promise }: { promise: PromiseData }) {
  return (
    <div className="card">
      <div className="flex justify-between items-start mb-2">
        <span className={`px-2 py-0.5 rounded text-xs font-medium ${statusColors[promise.status] || 'bg-gray-100'}`}>
          {promise.status}
        </span>
        {promise.policyArea && (
          <span className="text-xs text-gray-500">{promise.policyArea}</span>
        )}
      </div>
      <p className="text-sm">{promise.text}</p>
      {promise.sourceDate && (
        <p className="text-xs text-gray-400 mt-2">
          {promise.sourceType && `${promise.sourceType} - `}
          {new Date(promise.sourceDate).toLocaleDateString()}
        </p>
      )}
    </div>
  );
}
