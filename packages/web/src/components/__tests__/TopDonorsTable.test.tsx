import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { TopDonorsTable } from '../TopDonorsTable';

describe('TopDonorsTable', () => {
  it('renders donor names and amounts', () => {
    render(
      <TopDonorsTable
        donors={[
          { contributorName: 'John Doe', totalAmount: 5000, contributionCount: 3, industryCode: 'F0000', industryName: 'Finance' },
          { contributorName: 'Jane Smith', totalAmount: 2500, contributionCount: 1 },
        ]}
      />
    );

    expect(screen.getByText('John Doe')).toBeInTheDocument();
    expect(screen.getByText('Jane Smith')).toBeInTheDocument();
    expect(screen.getByText('$5,000')).toBeInTheDocument();
  });

  it('shows industry tags', () => {
    render(
      <TopDonorsTable
        donors={[
          { contributorName: 'John Doe', totalAmount: 5000, contributionCount: 3, industryName: 'Finance' },
        ]}
      />
    );

    expect(screen.getByText('Finance')).toBeInTheDocument();
  });

  it('shows empty state when no data', () => {
    render(<TopDonorsTable donors={[]} />);
    expect(screen.getByText(/No donor data/)).toBeInTheDocument();
  });
});
