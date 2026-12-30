/* Linux only. Loaded in the final Node process before a report is sent. */
#include <node_api.h>
#include <sys/prctl.h>
#include <sys/resource.h>

static napi_value init(napi_env env, napi_value exports) {
    const struct rlimit zero = { .rlim_cur = 0, .rlim_max = 0 };
    struct rlimit actual;
    napi_value protected_value;

    /* A piped core_pattern can ignore RLIMIT_CORE. Linux skips the core
       collector entirely when the crashing process is not dumpable. */
    if (prctl(PR_SET_DUMPABLE, 0L, 0L, 0L, 0L) != 0 ||
        setrlimit(RLIMIT_CORE, &zero) != 0 ||
        prctl(PR_GET_DUMPABLE, 0L, 0L, 0L, 0L) != 0 ||
        getrlimit(RLIMIT_CORE, &actual) != 0 ||
        actual.rlim_cur != 0 || actual.rlim_max != 0) {
        napi_throw_error(env, NULL, "parser crash-dump guard failed");
        return NULL;
    }

    if (napi_get_boolean(env, true, &protected_value) != napi_ok ||
        napi_set_named_property(env, exports, "protected", protected_value) != napi_ok) {
        napi_throw_error(env, NULL, "parser crash-dump guard unavailable");
        return NULL;
    }
    return exports;
}

NAPI_MODULE(parser_dump_guard, init)
