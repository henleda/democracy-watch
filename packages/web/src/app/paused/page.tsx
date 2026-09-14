import Image from 'next/image';
import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Project Paused',
  description: 'Democracy Watch is temporarily paused while we work on the next phase.',
  robots: { index: false, follow: false },
};

export default function PausedPage() {
  return (
    <div className="min-h-[70vh] flex items-center justify-center bg-gradient-to-b from-gray-50 to-white py-16">
      <div className="container mx-auto px-4 max-w-2xl text-center">
        <Image
          src="/logo.png"
          alt="Democracy Watch"
          width={320}
          height={160}
          className="mx-auto mb-8"
          priority
        />
        <h1 className="text-3xl md:text-4xl font-bold text-gray-900 mb-4">
          Democracy Watch is on{' '}
          <span className="text-brand-red">pause</span>
        </h1>
        <p className="text-lg text-gray-600 mb-6">
          We&apos;ve temporarily taken the data pipeline offline while we
          regroup on the next phase of the project.
        </p>
        <p className="text-gray-600">
          The site will be back when there&apos;s something new to share. Thanks
          for your patience.
        </p>
      </div>
    </div>
  );
}
