export const outgoing = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'] as const;
export const incoming = ['SALARY_CREDIT', 'REMITTANCE_IN'] as const;
export const money = new Set<string>([...outgoing, ...incoming]);
export const moneyOut = new Set<string>(outgoing);
export const moneyIn = new Set<string>(incoming);
