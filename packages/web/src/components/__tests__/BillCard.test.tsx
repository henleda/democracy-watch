import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { BillCard } from '../BillCard';
import type { BillListItem } from '@/lib/api';

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

const baseBill: BillListItem = {
  id: 'bill-1',
  congress: 118,
  billType: 'hr',
  billNumber: 1234,
  title: 'Test Healthcare Act',
};

describe('BillCard', () => {
  it('renders bill title', () => {
    render(<BillCard bill={baseBill} />);
    expect(screen.getByText('Test Healthcare Act')).toBeInTheDocument();
  });

  it('formats House bill identifier correctly', () => {
    render(<BillCard bill={baseBill} />);
    expect(screen.getByText('H.R. 1234')).toBeInTheDocument();
  });

  it('formats Senate bill identifier correctly', () => {
    const senateBill = { ...baseBill, billType: 's', billNumber: 42 };
    render(<BillCard bill={senateBill} />);
    expect(screen.getByText('S. 42')).toBeInTheDocument();
  });

  it('formats House resolution identifier correctly', () => {
    const hresBill = { ...baseBill, billType: 'hres', billNumber: 99 };
    render(<BillCard bill={hresBill} />);
    expect(screen.getByText('H.Res. 99')).toBeInTheDocument();
  });

  it('formats joint resolution identifier correctly', () => {
    const hjresBill = { ...baseBill, billType: 'hjres', billNumber: 7 };
    render(<BillCard bill={hjresBill} />);
    expect(screen.getByText('H.J.Res. 7')).toBeInTheDocument();
  });

  it('links to the bill detail page', () => {
    render(<BillCard bill={baseBill} />);
    const link = screen.getByRole('link');
    expect(link).toHaveAttribute('href', '/bills/hr-118-1234');
  });

  it('shows congress number', () => {
    render(<BillCard bill={baseBill} />);
    expect(screen.getByText('Congress 118')).toBeInTheDocument();
  });

  it('shows "No votes yet" when no votes', () => {
    render(<BillCard bill={baseBill} />);
    expect(screen.getByText('No votes yet')).toBeInTheDocument();
  });

  it('shows vote count when votes exist', () => {
    const billWithVotes = { ...baseBill, voteCount: 3 };
    render(<BillCard bill={billWithVotes} />);
    expect(screen.getByText('3 votes')).toBeInTheDocument();
  });

  it('shows singular "vote" for 1 vote', () => {
    const billWithOneVote = { ...baseBill, voteCount: 1 };
    render(<BillCard bill={billWithOneVote} />);
    expect(screen.getByText('1 vote')).toBeInTheDocument();
  });

  it('shows summary when provided', () => {
    const billWithSummary = { ...baseBill, summary: 'A bill about healthcare reform' };
    render(<BillCard bill={billWithSummary} />);
    expect(screen.getByText('A bill about healthcare reform')).toBeInTheDocument();
  });

  it('does not render summary section when no summary', () => {
    const { container } = render(<BillCard bill={baseBill} />);
    const paragraphs = container.querySelectorAll('p');
    expect(paragraphs).toHaveLength(0);
  });

  it('shows policy area when provided', () => {
    const billWithPolicy = { ...baseBill, policyArea: 'Health' };
    render(<BillCard bill={billWithPolicy} />);
    expect(screen.getByText('Health')).toBeInTheDocument();
  });

  it('shows sponsor name when provided', () => {
    const billWithSponsor = { ...baseBill, sponsorName: 'John Doe', sponsorParty: 'Democrat' };
    render(<BillCard bill={billWithSponsor} />);
    expect(screen.getByText('John Doe')).toBeInTheDocument();
  });

  it('shows "Pending" status for bills without action', () => {
    render(<BillCard bill={baseBill} />);
    expect(screen.getByText('Pending')).toBeInTheDocument();
  });

  it('shows "Passed" status for signed bills', () => {
    const passedBill = { ...baseBill, latestAction: 'Became Public Law No: 118-123' };
    render(<BillCard bill={passedBill} />);
    expect(screen.getByText('Passed')).toBeInTheDocument();
  });

  it('shows "Passed" status for bills signed by president', () => {
    const signedBill = { ...baseBill, latestAction: 'Signed by President on 2024-01-15' };
    render(<BillCard bill={signedBill} />);
    expect(screen.getByText('Passed')).toBeInTheDocument();
  });

  it('shows "Failed" for vetoed bills', () => {
    const vetoedBill = { ...baseBill, latestAction: 'Vetoed by President' };
    render(<BillCard bill={vetoedBill} />);
    expect(screen.getByText('Failed')).toBeInTheDocument();
  });

  it('shows "Failed" for bills that failed a vote', () => {
    const failedBill = { ...baseBill, latestAction: 'Failed to pass the House' };
    render(<BillCard bill={failedBill} />);
    expect(screen.getByText('Failed')).toBeInTheDocument();
  });

  it('shows "Pending" for introduced bills', () => {
    const introductionBill = { ...baseBill, latestAction: 'Referred to the Committee on Ways and Means' };
    render(<BillCard bill={introductionBill} />);
    expect(screen.getByText('Pending')).toBeInTheDocument();
  });

  it('handles unknown bill types with uppercase fallback', () => {
    const unknownBill = { ...baseBill, billType: 'xyz', billNumber: 1 };
    render(<BillCard bill={unknownBill} />);
    expect(screen.getByText('XYZ 1')).toBeInTheDocument();
  });

  it('applies correct party color for Republican sponsor', () => {
    const repBill = { ...baseBill, sponsorName: 'Jane Rep', sponsorParty: 'Republican' };
    const { container } = render(<BillCard bill={repBill} />);
    const dot = container.querySelector('.bg-red-500');
    expect(dot).toBeInTheDocument();
  });

  it('applies correct party color for Democrat sponsor', () => {
    const demBill = { ...baseBill, sponsorName: 'Jane Dem', sponsorParty: 'Democrat' };
    const { container } = render(<BillCard bill={demBill} />);
    const dot = container.querySelector('.bg-blue-500');
    expect(dot).toBeInTheDocument();
  });

  it('applies correct party color for Independent sponsor', () => {
    const indBill = { ...baseBill, sponsorName: 'Jane Ind', sponsorParty: 'Independent' };
    const { container } = render(<BillCard bill={indBill} />);
    const dot = container.querySelector('.bg-purple-500');
    expect(dot).toBeInTheDocument();
  });
});
