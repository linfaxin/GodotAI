// Built once on the Linux release host. Never emulate RENAME_NOREPLACE with
// a separate existence check: another process may create an empty directory.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    if (renameat2(AT_FDCWD, argv[1], AT_FDCWD, argv[2], RENAME_NOREPLACE) == 0)
        return 0;
    int error = errno;
    perror("renameat2");
    return error == EEXIST ? 17 : 1;
}
