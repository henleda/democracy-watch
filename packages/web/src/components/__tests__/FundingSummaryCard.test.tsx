import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { FundingSummaryCard } from '../FundingSummaryCard';

const mockSummary = {
  memberId: 'test-id',
  cycle: 2024,
  totalRaised: 1500000,
  individualTotal: 1000000,
  pacTotal: 500000,
  smallDonorTotal: 200000,
  largeDonorTotal: 1300000,
  contributionCount: 850,
  uniqueDonors: 400,
  topIndustryCode: 'F0000',
  topIndustryName: 'Finance',
};

describe('FundingSummaryCard', () => {
  it('renders funding overview', () => {
    render(<FundingSummaryCard summary={mockSummary} />);
    expect(screen.getByText(/Funding Overview/)).toBeInTheDocument();
    expect(screen.getByText('$1.5M')).toBeInTheDocument();
  });

  it('shows contribution count', () => {
    render(<FundingSummaryCard summary={mockSummary} />);
    expect(screen.getByText('850')).toBeInTheDocument();
  });

  it('shows unique donors count', () => {
    render(<FundingSummaryCard summary={mockSummary} />);
    expect(screen.getByText('400')).toBeInTheDocument();
  });

  it('shows top industry', () => {
    render(<FundingSummaryCard summary={mockSummary} />);
    expect(screen.getByText('Finance')).toBeInTheDocument();
  });

  it('shows individual vs PAC percentages', () => {
    render(<FundingSummaryCard summary={mockSummary} />);
    expect(screen.getByText(/Individual \(67%\)/)).toBeInTheDocument();
    expect(screen.getByText(/PAC \(33%\)/)).toBeInTheDocument();
  });
});
