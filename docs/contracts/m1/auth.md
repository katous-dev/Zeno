# M1 · Auth

Cookie refresh_token HttpOnly, SameSite=Lax, Path=/api/auth, Secure production, 7 ngày. Refresh và logout kiểm Origin. Access và blacklist 15 phút. Verify email 24 giờ, reset 15 phút, mail cooldown 60 giây. Grace NestJS 5 giây, M1 15 giây, request lặp trong grace không set cookie. Ngoài grace thu hồi family.

Controller NestJS giới hạn theo IP trong 300 giây cho register, resend, forgot, reset mỗi namespace 15, verify 20. Trong 60 giây login 30, refresh 60. Đối chiếu thêm giới hạn tài khoản của service khi test Plan 05.
