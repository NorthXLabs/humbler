resource "aws_s3_bucket" "intake" {
  bucket = "assurance-example-intake"
}

resource "aws_s3_bucket_versioning" "intake" {
  bucket = aws_s3_bucket.intake.id
  versioning_configuration {
    status = "Enabled"
  }
}
