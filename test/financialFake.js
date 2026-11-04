// Route-shaping tests use fake storage. Durable behavior is tested separately
// against PostgreSQL in financialRequests.test.js.
import { requestKey } from '../src/shared/services/financialRequests.js';
export const financialFake = {
  async recordEvent() {},
  async external(key,payload,send) {
    requestKey(key);
    try { return await send({id:'00000000-0000-4000-8000-000000000001',command_id:'00000000-0000-4000-8000-000000000002',order_id:'00000000-0000-4000-8000-000000000003'}); }
    catch(err) { return err.notDispatched?{status:503,body:{error:err.message}}:{status:202,body:{status:'unknown',message:'The order outcome is not confirmed.'}}; }
  },
};
