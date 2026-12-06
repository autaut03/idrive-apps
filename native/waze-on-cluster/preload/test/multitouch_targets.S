.text
.globl fixture_touch
.type fixture_touch,@function
fixture_touch:
    .byte 0xe9
    .long fixture_stock_touch - . - 4
.size fixture_touch, .-fixture_touch

.globl fixture_touch_alternate
fixture_touch_alternate:
    jmp fixture_stock_touch

.p2align 12
.globl fixture_register
.type fixture_register,@function
fixture_register:
    sub $8, %rsp
    pushq 24(%rsp)
    pushq 24(%rsp)
.globl fixture_register_call
fixture_register_call:
    call fixture_stock_register
    add $24, %rsp
    ret
.size fixture_register, .-fixture_register

.macro publish_path name
.globl fixture_publish_\name
.type fixture_publish_\name,@function
fixture_publish_\name:
    push %r12
    push %r13
    sub $8, %rsp
    mov %rsi, %r12
    mov %rdx, %r13
.globl fixture_publish_\name\()_call
fixture_publish_\name\()_call:
    call fixture_get_info
    mov %rax, %rsi
    mov %r12, %rdi
    call *%r13
    add $8, %rsp
    pop %r13
    pop %r12
    ret
.size fixture_publish_\name, .-fixture_publish_\name
.endm

publish_path start
publish_path update

.globl fixture_map
.type fixture_map,@function
fixture_map:
    .byte 0xb8
.globl fixture_map_immediate
fixture_map_immediate:
    .long 7
    ret
.size fixture_map, .-fixture_map
.section .note.GNU-stack,"",@progbits
