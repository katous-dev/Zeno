# M1 · Storage

- SDK dùng service account gắn targetUser của tenant. read_only cho đọc/list, write_only cho ghi và multipart, read_write cho cả hai theo policy. Bucket scope phải giới hạn cả ARN bucket và object. Kiểm tra deny ngoài phạm vi và sau revoke.
- PUT, GET và UploadPart ở Rustfs client NestJS đều dùng publicSignerClient với sharedCredentials. Host public tham gia SigV4, giữ nguyên path-style và region. Không suy diễn disable IAM tenant sẽ vô hiệu chữ ký chung. Test URL cũ trước và sau suspend, kể cả uploadId và partNumber.
- Public GET không cần key chỉ khi policy cho phép. Khi suspend gỡ public, bật block và thử lại qua S3 và CDN. Chỉ xác nhận khóa đủ khi các phép đọc và ghi cũ bị từ chối.
