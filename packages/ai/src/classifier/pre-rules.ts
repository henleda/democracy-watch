export interface ClassificationResult {
  industryCode: string;
  industryName: string;
  confidence: number;
  method: 'rule' | 'cache' | 'ai';
}

/**
 * Apply deterministic rules before AI classification.
 * Handles self-employed, retired, students, etc.
 */
export function applyPreRules(
  employer: string | null,
  occupation: string | null
): ClassificationResult | null {
  const emp = (employer || '').toUpperCase().trim();
  const occ = (occupation || '').toUpperCase().trim();

  // Retired
  if (
    emp === 'RETIRED' || emp === 'RETIRE' ||
    occ === 'RETIRED' || occ === 'RETIRE' ||
    emp === 'N/A' && occ === 'RETIRED'
  ) {
    return { industryCode: 'Z9600', industryName: 'Retired', confidence: 1.0, method: 'rule' };
  }

  // Not employed / Homemaker
  if (
    emp === 'NOT EMPLOYED' || emp === 'NONE' || emp === 'UNEMPLOYED' ||
    emp === 'HOMEMAKER' || occ === 'HOMEMAKER' ||
    emp === 'NOT APPLICABLE' || emp === 'NA'
  ) {
    return { industryCode: 'Z9500', industryName: 'Homemaker/Non-income earner', confidence: 1.0, method: 'rule' };
  }

  // Self-employed (needs further classification by occupation)
  if (
    emp === 'SELF-EMPLOYED' || emp === 'SELF EMPLOYED' || emp === 'SELF' ||
    emp === 'SELFEMPLOYED'
  ) {
    return classifySelfEmployed(occ);
  }

  // Student
  if (occ === 'STUDENT' || emp === 'STUDENT') {
    return { industryCode: 'Z9700', industryName: 'Student', confidence: 1.0, method: 'rule' };
  }

  // Information requested / not provided
  if (
    emp === 'INFORMATION REQUESTED' || emp === 'INFORMATION REQUESTED PER BEST EFFORTS' ||
    emp === 'REQUESTED' || emp === '' || !employer
  ) {
    return { industryCode: 'Z9999', industryName: 'Unknown/Information Requested', confidence: 0.5, method: 'rule' };
  }

  return null; // No rule matched, needs AI classification
}

function classifySelfEmployed(occupation: string): ClassificationResult {
  const occ = occupation.toUpperCase();

  if (occ.includes('ATTORNEY') || occ.includes('LAWYER') || occ.includes('LAW')) {
    return { industryCode: 'K1000', industryName: 'Lawyers/Law Firms', confidence: 0.9, method: 'rule' };
  }
  if (occ.includes('PHYSICIAN') || occ.includes('DOCTOR') || occ.includes('MEDICAL') || occ.includes('DENTIST')) {
    return { industryCode: 'H0100', industryName: 'Health Professionals', confidence: 0.9, method: 'rule' };
  }
  if (occ.includes('REAL ESTATE') || occ.includes('REALTOR')) {
    return { industryCode: 'F5100', industryName: 'Real Estate', confidence: 0.9, method: 'rule' };
  }
  if (occ.includes('CONSULTANT') || occ.includes('CONSULTING')) {
    return { industryCode: 'K2000', industryName: 'Business Services', confidence: 0.7, method: 'rule' };
  }
  if (occ.includes('FARMER') || occ.includes('RANCH') || occ.includes('AGRICULTURE')) {
    return { industryCode: 'A0000', industryName: 'Agriculture', confidence: 0.9, method: 'rule' };
  }
  if (occ.includes('WRITER') || occ.includes('AUTHOR') || occ.includes('JOURNALIST')) {
    return { industryCode: 'B0200', industryName: 'Media/Entertainment', confidence: 0.8, method: 'rule' };
  }
  if (occ.includes('ENGINEER') || occ.includes('SOFTWARE') || occ.includes('TECH')) {
    return { industryCode: 'C5120', industryName: 'Electronics/Technology', confidence: 0.8, method: 'rule' };
  }
  if (occ.includes('INVEST') || occ.includes('FINANC') || occ.includes('TRADER')) {
    return { industryCode: 'F0000', industryName: 'Finance/Insurance/Real Estate', confidence: 0.8, method: 'rule' };
  }

  return { industryCode: 'Z9800', industryName: 'Self-Employed/Other', confidence: 0.6, method: 'rule' };
}
