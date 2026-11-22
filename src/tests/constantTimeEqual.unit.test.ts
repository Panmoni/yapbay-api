import { expect } from 'chai';
import { constantTimeEqual } from '../utils/constantTimeEqual';

describe('constantTimeEqual', () => {
  it('returns true for equal strings', () => {
    expect(constantTimeEqual('Bearer s3cret-token', 'Bearer s3cret-token')).to.equal(true);
  });

  it('returns true for two empty strings', () => {
    expect(constantTimeEqual('', '')).to.equal(true);
  });

  it('returns false for unequal strings of the same length', () => {
    expect(constantTimeEqual('secret-aaaa', 'secret-aaab')).to.equal(false);
  });

  it('returns false (does not throw) for strings of different length', () => {
    expect(constantTimeEqual('short', 'a-much-longer-secret-value')).to.equal(false);
    expect(constantTimeEqual('', 'x')).to.equal(false);
  });

  it('is case-sensitive and compares multi-byte characters exactly', () => {
    expect(constantTimeEqual('Token', 'token')).to.equal(false);
    expect(constantTimeEqual('clé', 'cle')).to.equal(false);
    expect(constantTimeEqual('clé', 'clé')).to.equal(true);
  });
});
