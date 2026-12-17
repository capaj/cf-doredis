#include "lbaselib.c"
#include "lstrlib.c"

#define EXPORT(name) __attribute__((export_name(#name)))
#define IMPORT(name) __attribute__((import_module("radish"), import_name(#name)))

IMPORT(dispatch) int dispatch(int protected);
IMPORT(stop) __attribute__((noreturn)) void stop(int reason);

static char buffer[1024 * 1024];
static size_t remaining = 4 * 1024 * 1024;

void __wrap_exit(int status) { __builtin_trap(); }
void __wrap_abort(void) { __builtin_trap(); }
int __wrap___wasi_poll_oneoff(void *in, void *out, int count, void *n) { __builtin_trap(); }

static void *allocate(void *ud, void *ptr, size_t old, size_t next) {
  if (!next) {
    free(ptr);
    return NULL;
  }
  if (next > old) {
    if (next - old > remaining) stop(1);
    remaining -= next - old;
  }
  void *p = realloc(ptr, next);
  if (!p) stop(1);
  return p;
}

static void exhausted(lua_State *L, lua_Debug *ar) { stop(0); }

static int call(lua_State *L) {
  if (dispatch(0)) return lua_error(L);
  return 1;
}

static int pcall(lua_State *L) {
  dispatch(1);
  return 1;
}

static int no_global(lua_State *L) {
  return luaL_error(L, "Script attempted to create a global variable");
}

static int unpack_args(lua_State *L) {
  luaL_checktype(L, 1, LUA_TTABLE);
  int first = luaL_optint(L, 2, 1);
  int last = luaL_optint(L, 3, lua_objlen(L, 1));
  if (first < 1 || last > 256) return luaL_error(L, "Invalid unpack range");
  return luaB_unpack(L);
}

static const luaL_Reg globals[] = {
  {"assert", luaB_assert}, {"error", luaB_error}, {"next", luaB_next},
  {"pcall", luaB_pcall}, {"select", luaB_select}, {"tonumber", luaB_tonumber},
  {"tostring", luaB_tostring}, {"type", luaB_type}, {"unpack", unpack_args},
  {NULL, NULL}
};

static const luaL_Reg strings[] = {
  {"len", str_len}, {"sub", str_sub}, {"lower", str_lower}, {"upper", str_upper},
  {NULL, NULL}
};

static const luaL_Reg redis[] = {
  {"call", call}, {"pcall", pcall}, {NULL, NULL}
};

EXPORT(init) lua_State *init(void) {
  lua_State *L = lua_newstate(allocate, NULL);
  lua_pushvalue(L, LUA_GLOBALSINDEX);
  luaL_register(L, NULL, globals);
  auxopen(L, "ipairs", luaB_ipairs, ipairsaux);
  auxopen(L, "pairs", luaB_pairs, luaB_next);
  lua_pushliteral(L, LUA_VERSION);
  lua_setglobal(L, "_VERSION");
  luaL_register(L, "redis", redis);
  luaL_register(L, "string", strings);
  createmetatable(L);
  luaopen_math(L);
  lua_settop(L, 0);
  lua_pushboolean(L, 0);
  lua_setglobal(L, "KEYS");
  lua_pushboolean(L, 0);
  lua_setglobal(L, "ARGV");
  lua_newtable(L);
  lua_pushcfunction(L, no_global);
  lua_setfield(L, -2, "__newindex");
  lua_setmetatable(L, LUA_GLOBALSINDEX);
  lua_sethook(L, exhausted, LUA_MASKCOUNT, 100000);
  return L;
}

EXPORT(scratch) char *scratch(void) { return buffer; }

EXPORT(compile) int compile(lua_State *L, size_t n) {
  if (n > sizeof(buffer) || (n && buffer[0] == LUA_SIGNATURE[0])) return -1;
  return luaL_loadbuffer(L, buffer, n, "@user_script");
}

EXPORT(install) void install(lua_State *L, int keys) {
  lua_setglobal(L, keys ? "KEYS" : "ARGV");
}

EXPORT(status) void status(lua_State *L, int error) {
  lua_setfield(L, -2, error ? "err" : "ok");
}

EXPORT(field) void field(lua_State *L, int error) {
  lua_getfield(L, -1, error ? "err" : "ok");
}

EXPORT(bytes) const char *bytes(lua_State *L, int index) {
  if (lua_type(L, index) == LUA_TNUMBER) {
    char text[64];
    snprintf(text, sizeof(text), "%.17g", lua_tonumber(L, index));
    lua_pushstring(L, text);
    lua_replace(L, index);
  }
  return lua_tostring(L, index);
}
