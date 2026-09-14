import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { IndustryBreakdownChart } from '../IndustryBreakdownChart';

describe('IndustryBreakdownChart', () => {
  it('renders industry names and amounts', () => {
    render(
      <IndustryBreakdownChart
        industries={[
          { industryCode: 'F0000', industryName: 'Finance', totalAmount: 500000, contributionCount: 100, percentage: 50 },
          { industryCode: 'K1000', industryName: 'Lawyers', totalAmount: 300000, contributionCount: 60, percentage: 30 },
        ]}
      />
    );

    expect(screen.getByText('Finance')).toBeInTheDocument();
    expect(screen.getByText('Lawyers')).toBeInTheDocument();
    expect(screen.getByText(/\$500K/)).toBeInTheDocument();
  });

  it('shows empty state when no data', () => {
    render(<IndustryBreakdownChart industries={[]} />);
    expect(screen.getByText(/No industry data/)).toBeInTheDocument();
  });
});
