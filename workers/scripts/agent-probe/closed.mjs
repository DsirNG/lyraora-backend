// No service, data, schedule, production endpoint or credentials. Previews supply their own handlers.
export default { fetch() { return new Response(null,{status:404}); } };
