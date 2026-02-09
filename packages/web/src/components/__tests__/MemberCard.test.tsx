import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { MemberCard } from '../MemberCard';
import type { MemberListItem } from '@/lib/api';

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

const baseMember: MemberListItem = {
  id: 'mem-1',
  bioguideId: 'B001',
  fullName: 'Jane Smith',
  party: 'Democrat',
  stateCode: 'TX',
  chamber: 'house',
  district: '21',
  isActive: true,
};

describe('MemberCard', () => {
  it('renders member name and party', () => {
    render(<MemberCard member={baseMember} />);
    expect(screen.getByText('Jane Smith')).toBeInTheDocument();
    expect(screen.getByText('Democrat')).toBeInTheDocument();
  });

  it('links to the member detail page', () => {
    render(<MemberCard member={baseMember} />);
    const link = screen.getByRole('link');
    expect(link).toHaveAttribute('href', '/members/mem-1');
  });

  it('renders initials in the avatar', () => {
    render(<MemberCard member={baseMember} />);
    expect(screen.getByText('JS')).toBeInTheDocument();
  });

  it('does not render a badge when badge prop is omitted', () => {
    const { container } = render(<MemberCard member={baseMember} />);
    const badges = container.querySelectorAll('.bg-gray-100');
    expect(badges).toHaveLength(0);
  });

  it('renders a district badge when badge prop is provided', () => {
    render(<MemberCard member={baseMember} badge="TX-21" />);
    expect(screen.getByText('TX-21')).toBeInTheDocument();
  });

  it('shows Senator label for senate chamber', () => {
    const senator = { ...baseMember, chamber: 'senate' as const, district: undefined };
    render(<MemberCard member={senator} />);
    expect(screen.getByText(/Senator/)).toBeInTheDocument();
  });
});
