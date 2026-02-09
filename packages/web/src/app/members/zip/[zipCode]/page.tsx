import { getMembersByZip } from '@/lib/api';
import { MemberCard } from '@/components/MemberCard';
import { AddressConfirmForm } from '@/components/AddressConfirmForm';
import Link from 'next/link';

interface PageProps {
  params: { zipCode: string };
}

export async function generateMetadata({ params }: PageProps) {
  return {
    title: `Representatives for ${params.zipCode} | Democracy Watch`,
    description: `Find your congressional representatives for ZIP code ${params.zipCode}`,
  };
}

export default async function ZipResultsPage({ params }: PageProps) {
  const { zipCode } = params;

  try {
    const response = await getMembersByZip(zipCode);
    const result = response.data;

    const hasSenators = result.senators.length > 0;
    const hasReps = result.representatives.districts.length > 0;

    if (!hasSenators && !hasReps) {
      return (
        <div className="container mx-auto px-4 py-12">
          <h1 className="text-2xl font-bold mb-4">
            No Representatives Found
          </h1>
          <p className="text-gray-600 mb-4">
            We couldn&apos;t find representatives for ZIP code {zipCode}. This
            could mean:
          </p>
          <ul className="list-disc list-inside text-gray-600 mb-8">
            <li>The ZIP code is invalid</li>
            <li>Our database is still being populated</li>
          </ul>
          <Link href="/" className="btn-primary">
            Try Another ZIP Code
          </Link>
        </div>
      );
    }

    return (
      <div className="container mx-auto px-4 py-12">
        <div className="mb-8">
          <Link href="/" className="text-primary-600 hover:underline">
            &larr; Back to Search
          </Link>
        </div>

        <h1 className="text-3xl font-bold mb-2">
          Your Representatives
        </h1>
        <p className="text-gray-600 mb-8">
          ZIP code {result.zipCode} &bull; {result.state.name}
        </p>

        {/* Senators */}
        {hasSenators && (
          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">
              Senators ({result.senators.length})
            </h2>
            <div className="grid md:grid-cols-2 gap-4">
              {result.senators.map((senator) => (
                <MemberCard key={senator.id} member={senator} />
              ))}
            </div>
          </section>
        )}

        {/* House Representatives */}
        {hasReps && result.representatives.confirmed ? (
          <section>
            <h2 className="text-xl font-semibold mb-4">
              Your Representative
            </h2>
            <div className="grid md:grid-cols-2 gap-4">
              {result.representatives.districts.map((d) => (
                <MemberCard
                  key={d.member.id}
                  member={d.member}
                  badge={d.districtId}
                />
              ))}
            </div>
          </section>
        ) : hasReps ? (
          <section>
            <h2 className="text-xl font-semibold mb-4">
              Possible Representatives ({result.representatives.count})
            </h2>

            {result.representatives.message && (
              <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
                {result.representatives.message}
              </div>
            )}

            <div className="grid md:grid-cols-2 gap-4">
              {result.representatives.districts.map((d) => (
                <MemberCard
                  key={d.member.id}
                  member={d.member}
                  badge={d.districtId}
                />
              ))}
            </div>

            <AddressConfirmForm
              zipCode={result.zipCode}
              stateCode={result.state.code}
            />
          </section>
        ) : null}
      </div>
    );
  } catch (error) {
    console.error('ZIP lookup error:', error);

    return (
      <div className="container mx-auto px-4 py-12">
        <h1 className="text-2xl font-bold mb-4 text-red-600">
          Error Loading Representatives
        </h1>
        <p className="text-gray-600 mb-8">
          We encountered an error while looking up representatives. Please try
          again later.
        </p>
        <Link href="/" className="btn-primary">
          Go Back
        </Link>
      </div>
    );
  }
}
