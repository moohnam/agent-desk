export { HttpError } from '../../shared/http-error.ts';


export const retryableStatus = (status: number) => status >= 500 || [408, 425, 429].includes(status);
