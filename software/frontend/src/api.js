import { createBackendApi } from './backendApi.js';
import { mockApi } from './mockApi.js';

export const demoMode = import.meta.env.VITE_API_MODE !== 'backend';
export const api = demoMode ? mockApi : createBackendApi();
