import { createContext, useContext } from 'react';
import type { AuthState } from './auth';

export const AuthCtx = createContext<AuthState>({ mode: 'local' });
export const useAuth = () => useContext(AuthCtx);
