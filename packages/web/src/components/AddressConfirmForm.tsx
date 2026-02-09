'use client';

import { useState } from 'react';
import { confirmRepresentative, type ConfirmResult, type MemberListItem } from '@/lib/api';
import { MemberCard } from './MemberCard';

interface AddressConfirmFormProps {
  zipCode: string;
  stateCode: string;
}

export function AddressConfirmForm({ zipCode, stateCode }: AddressConfirmFormProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [address, setAddress] = useState('');
  const [city, setCity] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ConfirmResult | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);

    try {
      const response = await confirmRepresentative(zipCode, address, city, stateCode);
      setResult(response.data);
    } catch {
      setError('Could not determine your district. Please check your address and try again.');
    } finally {
      setLoading(false);
    }
  }

  if (result?.representative) {
    return (
      <div className="mt-6 rounded-lg border-2 border-green-200 bg-green-50 p-6">
        <div className="mb-4 flex items-center gap-2">
          <svg className="h-5 w-5 text-green-600" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <span className="font-semibold text-green-800">
            Confirmed: District {result.districtId}
          </span>
        </div>
        <MemberCard member={result.representative} badge={result.districtId} />
      </div>
    );
  }

  return (
    <div className="mt-6">
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className="text-sm font-medium text-primary-600 hover:underline"
      >
        {isOpen ? 'Hide address form' : 'Enter your address for exact match'}
      </button>

      {isOpen && (
        <form onSubmit={handleSubmit} className="mt-4 rounded-lg border border-gray-200 bg-white p-6">
          <div className="mb-4 grid gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label htmlFor="address" className="mb-1 block text-sm font-medium text-gray-700">
                Street Address
              </label>
              <input
                id="address"
                type="text"
                required
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder="123 Main St"
                className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
              />
            </div>
            <div>
              <label htmlFor="city" className="mb-1 block text-sm font-medium text-gray-700">
                City
              </label>
              <input
                id="city"
                type="text"
                required
                value={city}
                onChange={(e) => setCity(e.target.value)}
                placeholder="San Antonio"
                className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
              />
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label htmlFor="state" className="mb-1 block text-sm font-medium text-gray-700">
                  State
                </label>
                <input
                  id="state"
                  type="text"
                  disabled
                  value={stateCode}
                  className="w-full rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-500"
                />
              </div>
              <div>
                <label htmlFor="zip" className="mb-1 block text-sm font-medium text-gray-700">
                  ZIP
                </label>
                <input
                  id="zip"
                  type="text"
                  disabled
                  value={zipCode}
                  className="w-full rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-500"
                />
              </div>
            </div>
          </div>

          {error && (
            <p className="mb-4 text-sm text-red-600">{error}</p>
          )}

          {result && !result.representative && (
            <p className="mb-4 text-sm text-amber-600">
              We confirmed your district ({result.districtId}) but couldn&apos;t find the representative in our database yet.
            </p>
          )}

          <button
            type="submit"
            disabled={loading}
            className="btn-primary disabled:opacity-50"
          >
            {loading ? 'Looking up...' : 'Find My Representative'}
          </button>

          <p className="mt-3 text-xs text-gray-500">
            We use your address only to determine your district. We don&apos;t store it.
          </p>
        </form>
      )}
    </div>
  );
}
