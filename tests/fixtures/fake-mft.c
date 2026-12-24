#include <stdint.h>
#include <stdlib.h>
#include <string.h>
typedef struct obj {
    void **v;
    int refs;
    unsigned char bytes[64];
    int len;
    struct obj *buf;
} Obj;
typedef struct {
    int id;
    Obj *sample;
    int flags;
    Obj *events;
} Output;
static int n, started, mode, inputs, outputs, change, set, drain, rejected;
int Live() { return n + started; }
int Sets() { return set; }
void Reset(int m) {
    mode = m;
    inputs = outputs = change = set = drain = rejected = 0;
}
int ok() { return 0; }
int ref(Obj *o) { return ++o->refs; }
int release(Obj *o) {
    if (!--o->refs) {
        if (o->buf)
            release(o->buf);
        free(o->v);
        free(o);
        n--;
        return 0;
    }
    return o->refs;
}
Obj *make() {
    Obj *o = calloc(1, sizeof(Obj));
    n++;
    o->refs = 1;
    o->v = calloc(45, sizeof(void *));
    for (int i = 0; i < 45; i++)
        o->v[i] = ok;
    o->v[1] = ref;
    o->v[2] = release;
    return o;
}
int query(Obj *o, void *guid, Obj **ptr) {
    *ptr = make();
    return mode == 1 ? 0x80004005 : 0;
}
int lock(Obj *o, void **p, int *capacity, int *len) {
    *p = o->bytes;
    *len = o->len;
    *capacity = 64;
    return 0;
}
int add(Obj *o, Obj *buf) {
    if (mode == 2)
        return 0x80004005;
    o->buf = buf;
    ref(buf);
    return 0;
}
int get(Obj *o, Obj **buf) {
    *buf = o->buf;
    ref(*buf);
    return 0;
}
int guid(Obj *o, void *key, void *out) {
    uint32_t type[] = {0x34363248, 0x00100000, 0xaa000080, 0x719b3800};
    memcpy(out, type, 16);
    return 0;
}
int size(Obj *o, void *key, int64_t *out) {
    *out = ((int64_t)2 << 32) | 2;
    return 0;
}
int MFStartup(int v, int f) {
    started++;
    return 0;
}
int MFShutdown() {
    started--;
    return 0;
}
int MFCreateSample(Obj **o) {
    *o = make();
    (*o)->v[42] = add;
    (*o)->v[41] = get;
    return 0;
}
int MFCreateMemoryBuffer(int len, Obj **o) {
    *o = make();
    (*o)->v[3] = lock;
    return 0;
}
int MFCreateMediaType(Obj **o) {
    *o = make();
    (*o)->v[10] = guid;
    (*o)->v[8] = size;
    return 0;
}
int available(Obj *o, int stream, int idx, Obj **t) { return idx ? 0xc00d36b9 : MFCreateMediaType(t); }
int message(Obj *o, int msg, void *x) {
    if (msg == 1)
        drain = 1;
    if (msg == 0x10000003)
        drain = 0;
    return 0;
}
int input() {
    if (mode == 6 && inputs == 1 && !rejected) {
        rejected = 1;
        return 0xc00d36b5;
    }
    inputs++;
    return 0;
}
int settype() {
    set++;
    return mode == 3 ? 0x80004005 : 0;
}
int info(Obj *o, int id, int *s) {
    s[0] = mode == 4 ? 256 : 0;
    s[1] = 64;
    s[2] = 0;
    return 0;
}
int output(Obj *o, int flags, int count, Output *p, int *status) {
    p->events = make();
    if (inputs == outputs || (inputs % 2 && !drain && !(inputs == 1 && rejected)))
        return 0xc00d6d72;
    if (!change++ || mode == 5)
        return 0xc00d6d61;
    if (!p->sample) {
        MFCreateSample(&p->sample);
        MFCreateMemoryBuffer(64, &p->sample->buf);
    }
    p->sample->buf->len = 1;
    p->sample->buf->bytes[0] = ++outputs;
    return 0;
}
int CoCreateInstance(void *c, void *outer, int flags, void *iid, Obj **o) {
    *o = make();
    void **v = (*o)->v;
    v[0] = query;
    v[7] = info;
    v[14] = available;
    v[16] = settype;
    v[23] = message;
    v[24] = input;
    v[25] = output;
    return 0;
}
