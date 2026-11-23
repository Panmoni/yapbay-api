// Simple script to test the transaction endpoints
import axios from 'axios';
import * as dotenv from 'dotenv';

dotenv.config();

const API_URL = 'http://localhost:3000'; // Adjust if your API runs on a different port
const JWT_TOKEN = process.env.TEST_JWT_TOKEN; // Add a test token to your .env file

if (!JWT_TOKEN) {
  console.error('Please set TEST_JWT_TOKEN in your .env file');
  process.exit(1);
}

const api = axios.create({
  baseURL: API_URL,
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${JWT_TOKEN}`,
  },
});

function describeError(error: unknown): unknown {
  if (axios.isAxiosError(error)) {
    return error.response?.data ?? error.message;
  }
  return error instanceof Error ? error.message : error;
}

async function testRecordTransaction(): Promise<number | null> {
  try {
    const response = await api.post('/transactions/record', {
      trade_id: 1, // Replace with a valid trade ID from your database
      transaction_hash: `0x${'1'.repeat(64)}`,
      transaction_type: 'FUND_ESCROW',
      from_address: `0x${'a'.repeat(40)}`,
      to_address: `0x${'b'.repeat(40)}`,
      amount: '100',
      token_type: 'USDC',
      status: 'SUCCESS',
      metadata: {
        test: 'metadata',
        someValue: 123,
      },
    });

    console.log('Record Transaction Response:', response.data);
    return response.data.transactionId;
  } catch (error) {
    console.error('Error recording transaction:', describeError(error));
    return null;
  }
}

async function testGetTradeTransactions(tradeId: number): Promise<void> {
  try {
    const response = await api.get(`/transactions/trade/${tradeId}`);
    console.log('Trade Transactions Response:', response.data);
  } catch (error) {
    console.error('Error getting trade transactions:', describeError(error));
  }
}

async function testGetUserTransactions(): Promise<void> {
  try {
    const response = await api.get('/transactions/user');
    console.log('User Transactions Response:', response.data);
  } catch (error) {
    console.error('Error getting user transactions:', describeError(error));
  }
}

async function runTests(): Promise<void> {
  console.log('Testing transaction endpoints...');

  // Test recording a transaction
  const transactionId = await testRecordTransaction();

  if (transactionId) {
    // Test getting trade transactions
    await testGetTradeTransactions(1); // Replace with a valid trade ID

    // Test getting user transactions
    await testGetUserTransactions();
  }

  console.log('Tests completed.');
}

runTests();
