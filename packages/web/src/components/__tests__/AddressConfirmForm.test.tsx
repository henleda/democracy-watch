import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AddressConfirmForm } from '../AddressConfirmForm';

const mockConfirmRepresentative = vi.fn();

vi.mock('@/lib/api', () => ({
  confirmRepresentative: (...args: unknown[]) => mockConfirmRepresentative(...args),
}));

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

const confirmedResult = {
  data: {
    confirmed: true,
    addressUsed: '123 Main St, San Antonio, TX',
    districtId: 'TX-21',
    senators: [],
    representative: {
      id: 'mem-1',
      bioguideId: 'B001',
      fullName: 'Chip Roy',
      party: 'Republican' as const,
      stateCode: 'TX',
      chamber: 'house' as const,
      district: '21',
      isActive: true,
    },
  },
};

describe('AddressConfirmForm', () => {
  beforeEach(() => {
    mockConfirmRepresentative.mockReset();
  });

  it('starts with the form collapsed', () => {
    render(<AddressConfirmForm zipCode="78209" stateCode="TX" />);
    expect(screen.getByText('Enter your address for exact match')).toBeInTheDocument();
    expect(screen.queryByLabelText('Street Address')).not.toBeInTheDocument();
  });

  it('toggles the form open and closed', async () => {
    const user = userEvent.setup();
    render(<AddressConfirmForm zipCode="78209" stateCode="TX" />);

    await user.click(screen.getByText('Enter your address for exact match'));
    expect(screen.getByLabelText('Street Address')).toBeInTheDocument();
    expect(screen.getByLabelText('City')).toBeInTheDocument();

    // State and ZIP are pre-filled and disabled
    const stateInput = screen.getByLabelText('State') as HTMLInputElement;
    expect(stateInput.value).toBe('TX');
    expect(stateInput).toBeDisabled();

    const zipInput = screen.getByLabelText('ZIP') as HTMLInputElement;
    expect(zipInput.value).toBe('78209');
    expect(zipInput).toBeDisabled();

    // Toggle closed
    await user.click(screen.getByText('Hide address form'));
    expect(screen.queryByLabelText('Street Address')).not.toBeInTheDocument();
  });

  it('shows privacy notice when form is open', async () => {
    const user = userEvent.setup();
    render(<AddressConfirmForm zipCode="78209" stateCode="TX" />);
    await user.click(screen.getByText('Enter your address for exact match'));
    expect(screen.getByText(/don't store it/)).toBeInTheDocument();
  });

  it('calls confirmRepresentative and shows confirmed member on success', async () => {
    mockConfirmRepresentative.mockResolvedValueOnce(confirmedResult);
    const user = userEvent.setup();
    render(<AddressConfirmForm zipCode="78209" stateCode="TX" />);

    await user.click(screen.getByText('Enter your address for exact match'));
    await user.type(screen.getByLabelText('Street Address'), '123 Main St');
    await user.type(screen.getByLabelText('City'), 'San Antonio');
    await user.click(screen.getByText('Find My Representative'));

    await waitFor(() => {
      expect(screen.getByText('Chip Roy')).toBeInTheDocument();
    });
    expect(screen.getByText(/Confirmed: District TX-21/)).toBeInTheDocument();
    expect(mockConfirmRepresentative).toHaveBeenCalledWith('78209', '123 Main St', 'San Antonio', 'TX');
  });

  it('shows loading state during submission', async () => {
    // Never resolve so we can check loading state
    mockConfirmRepresentative.mockReturnValue(new Promise(() => {}));
    const user = userEvent.setup();
    render(<AddressConfirmForm zipCode="78209" stateCode="TX" />);

    await user.click(screen.getByText('Enter your address for exact match'));
    await user.type(screen.getByLabelText('Street Address'), '123 Main St');
    await user.type(screen.getByLabelText('City'), 'San Antonio');
    await user.click(screen.getByText('Find My Representative'));

    expect(screen.getByText('Looking up...')).toBeInTheDocument();
  });

  it('shows error message when API call fails', async () => {
    mockConfirmRepresentative.mockRejectedValueOnce(new Error('API error: 502'));
    const user = userEvent.setup();
    render(<AddressConfirmForm zipCode="78209" stateCode="TX" />);

    await user.click(screen.getByText('Enter your address for exact match'));
    await user.type(screen.getByLabelText('Street Address'), '123 Main St');
    await user.type(screen.getByLabelText('City'), 'San Antonio');
    await user.click(screen.getByText('Find My Representative'));

    await waitFor(() => {
      expect(screen.getByText(/Could not determine your district/)).toBeInTheDocument();
    });
  });

  it('shows fallback message when confirmed but no representative found', async () => {
    const noRepResult = {
      data: {
        ...confirmedResult.data,
        representative: null,
      },
    };
    mockConfirmRepresentative.mockResolvedValueOnce(noRepResult);
    const user = userEvent.setup();
    render(<AddressConfirmForm zipCode="78209" stateCode="TX" />);

    await user.click(screen.getByText('Enter your address for exact match'));
    await user.type(screen.getByLabelText('Street Address'), '123 Main St');
    await user.type(screen.getByLabelText('City'), 'San Antonio');
    await user.click(screen.getByText('Find My Representative'));

    await waitFor(() => {
      expect(screen.getByText(/confirmed your district.*couldn't find the representative/)).toBeInTheDocument();
    });
  });
});
