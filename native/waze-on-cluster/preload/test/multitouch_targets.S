.text
.globl fixture_touch
.type fixture_touch,@function
fixture_touch:
    nop
    nop
    nop
    nop
    nop
    jmp fixture_stock_touch
.size fixture_touch, .-fixture_touch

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
